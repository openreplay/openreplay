package ender

import (
	"context"
	"fmt"
	"math"
	"strings"

	config "openreplay/backend/internal/config/ender"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/messages"
	"openreplay/backend/pkg/queue/types"
	"openreplay/backend/pkg/sessions"
	"openreplay/backend/pkg/storage"
)

type DeliveryTracker interface {
	Track(sessionID, timestamp uint64) func(error)
}

func canStoreDuration(timestamp, startTimestamp uint64) bool {
	if timestamp > math.MaxInt64 {
		return false
	}
	return timestamp < startTimestamp || timestamp-startTimestamp <= math.MaxInt32
}

func ProcessEndedSessions(
	ctx context.Context,
	candidates map[uint64]uint64,
	retry map[uint64]bool,
	loaded map[uint64]*sessions.Session,
	sessManager sessions.Sessions,
	producer types.Producer,
	cfg *config.Config,
	log logger.Logger,
	details *LogDetails,
	tracker DeliveryTracker,
) map[uint64]bool {
	completed := make(map[uint64]bool, len(candidates))
	toUpdate := make(map[uint64]uint64, len(candidates)) // sessionID -> timestamp
	prevDur := make(map[uint64]uint64, len(candidates))  // sessionID -> duration before the update

	for sessionID, timestamp := range candidates {
		sess := loaded[sessionID]
		if sess == nil {
			details.NotFound[sessionID] = timestamp
			completed[sessionID] = true
			continue
		}
		var currDuration uint64
		if sess.Duration != nil {
			currDuration = *sess.Duration
		}
		newDur := timestamp - sess.Timestamp
		if retry[sessionID] && sess.Duration != nil && newDur <= currDuration {
			sessCtx := context.WithValue(ctx, "sessionID", fmt.Sprintf("%d", sessionID))
			if produceSessionEnd(sessCtx, sessionID, sess.Timestamp+currDuration, sess, sessManager, producer, cfg, log, details, tracker) {
				details.Retried++
				completed[sessionID] = true
			}
			continue
		}
		if currDuration == newDur {
			if sess.Duration != nil {
				details.Duplicated[sessionID] = currDuration
				completed[sessionID] = true
				continue
			}
			log.Info(ctx, "ending zero-duration session, sessID: %d", sessionID)
		}
		if currDuration > newDur {
			details.Shorter[sessionID] = int64(currDuration) - int64(newDur)
			completed[sessionID] = true
			continue
		}
		if !canStoreDuration(timestamp, sess.Timestamp) {
			details.Failed[sessionID] = timestamp
			completed[sessionID] = true
			continue
		}
		toUpdate[sessionID] = timestamp
		prevDur[sessionID] = currDuration
	}

	if len(toUpdate) == 0 {
		return completed
	}

	newDurs, err := sessManager.UpdateDurations(toUpdate)
	if err != nil {
		log.Error(ctx, "batch duration update failed, falling back per-session: %s", err)
		for sessionID, timestamp := range toUpdate {
			sessCtx := context.WithValue(ctx, "sessionID", fmt.Sprintf("%d", sessionID))
			if ProcessEndedSession(sessCtx, sessionID, timestamp, loaded[sessionID], sessManager, producer, cfg, log, details, tracker) {
				completed[sessionID] = true
			}
		}
		return completed
	}

	for sessionID, timestamp := range toUpdate {
		newDuration, ok := newDurs[sessionID]
		if !ok {
			// No RETURNING row: the session isn't in the table.
			details.NotFound[sessionID] = timestamp
			completed[sessionID] = true
			continue
		}
		sessCtx := context.WithValue(ctx, "sessionID", fmt.Sprintf("%d", sessionID))
		if emitSessionEnd(sessCtx, sessionID, timestamp, loaded[sessionID], prevDur[sessionID], newDuration, sessManager, producer, cfg, log, details, tracker) {
			completed[sessionID] = true
		}
	}
	return completed
}

func ProcessEndedSession(
	ctx context.Context,
	sessionID uint64,
	timestamp uint64,
	sess *sessions.Session,
	sessManager sessions.Sessions,
	producer types.Producer,
	cfg *config.Config,
	log logger.Logger,
	details *LogDetails,
	tracker DeliveryTracker,
) bool {
	if sess == nil {
		details.NotFound[sessionID] = timestamp
		return true
	}

	var currDuration uint64
	if sess.Duration != nil {
		currDuration = *sess.Duration
	}
	newDur := timestamp - sess.Timestamp
	if currDuration == newDur {
		if sess.Duration != nil {
			details.Duplicated[sessionID] = currDuration
			return true
		}
		log.Info(ctx, "ending zero-duration session, sessID: %d", sessionID)
	}
	if currDuration > newDur {
		details.Shorter[sessionID] = int64(currDuration) - int64(newDur)
		return true
	}
	if !canStoreDuration(timestamp, sess.Timestamp) {
		details.Failed[sessionID] = timestamp
		return true
	}

	newDuration, err := sessManager.UpdateDuration(sessionID, timestamp)
	if err != nil {
		switch {
		case strings.Contains(err.Error(), "integer out of range"):
			details.Failed[sessionID] = timestamp
			return true
		case strings.Contains(err.Error(), "is less than zero for uint64"):
			details.Negative[sessionID] = timestamp
			return true
		case strings.Contains(err.Error(), "no rows in result set"):
			details.NotFound[sessionID] = timestamp
			return true
		}
		details.UpdateErrors++
		log.Error(ctx, "can't update session duration, err: %s", err)
		return false
	}
	return emitSessionEnd(ctx, sessionID, timestamp, sess, currDuration, newDuration, sessManager, producer, cfg, log, details, tracker)
}

func emitSessionEnd(
	ctx context.Context,
	sessionID uint64,
	timestamp uint64,
	sess *sessions.Session,
	currDuration uint64,
	newDuration uint64,
	sessManager sessions.Sessions,
	producer types.Producer,
	cfg *config.Config,
	log logger.Logger,
	details *LogDetails,
	tracker DeliveryTracker,
) bool {
	// Re-check after the update — could have raced with another path.
	if currDuration == newDuration && currDuration != 0 {
		details.Duplicated[sessionID] = currDuration
		return true
	}

	if !produceSessionEnd(ctx, sessionID, timestamp, sess, sessManager, producer, cfg, log, details, tracker) {
		return false
	}

	if currDuration != 0 {
		details.Diff[sessionID] = int64(newDuration) - int64(currDuration)
		details.Updated++
	} else {
		details.New++
	}
	return true
}

func produceSessionEnd(
	ctx context.Context,
	sessionID uint64,
	timestamp uint64,
	sess *sessions.Session,
	sessManager sessions.Sessions,
	producer types.Producer,
	cfg *config.Config,
	log logger.Logger,
	details *LogDetails,
	tracker DeliveryTracker,
) bool {
	msg := &messages.SessionEnd{Timestamp: timestamp}
	if cfg.UseEncryption {
		if key := storage.GenerateEncryptionKey(); key != nil {
			if err := sessManager.UpdateEncryptionKey(sessionID, key); err != nil {
				log.Warn(ctx, "can't save session encryption key: %s, session will not be encrypted", err)
			} else {
				msg.EncryptionKey = string(key)
			}
		}
	}

	ack := tracker.Track(sessionID, timestamp)
	if sess.Platform == "ios" || sess.Platform == "android" {
		mobileMsg := &messages.MobileSessionEnd{Timestamp: timestamp}
		if err := producer.ProduceWithAck(cfg.TopicRawMobile, sessionID, mobileMsg.Encode(), ack); err != nil {
			details.ProduceErrors++
			log.Error(ctx, "can't send MobileSessionEnd to mobile topic: %s", err)
			ack(err)
			return false
		}
		if err := producer.Produce(cfg.TopicRawImages, sessionID, mobileMsg.Encode()); err != nil {
			details.ProduceCanvasErrors++
			log.Error(ctx, "can't send MobileSessionEnd signal to canvas topic: %s", err)
		}
	} else {
		if err := producer.ProduceWithAck(cfg.TopicRawAssets, sessionID, msg.Encode(), ack); err != nil {
			details.ProduceErrors++
			log.Error(ctx, "can't send sessionEnd to raw topic: %s", err)
			ack(err)
			return false
		}
		if err := producer.Produce(cfg.TopicCanvasImages, sessionID, msg.Encode()); err != nil {
			details.ProduceCanvasErrors++
			log.Error(ctx, "can't send sessionEnd signal to canvas topic: %s", err)
		}
	}
	return true
}
