package ender

import (
	"context"
	"fmt"
	"sync"
	"time"

	"openreplay/backend/pkg/cleanup/registry"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/messages"
	"openreplay/backend/pkg/metrics/ender"
)

type EndedSessionHandler func(candidates map[uint64]uint64, retry map[uint64]bool) map[uint64]bool

// session holds information about user's session live status
type session struct {
	lastTimestamp int64 // timestamp from message broker
	lastUpdate    int64 // local timestamp
	lastUserTime  uint64
	isEnded       bool
	emitPending   bool // sessionEnd was not delivered
	pendingSince  int64
	holdReleased  bool
}

type sentEnd struct {
	sessionID uint64
	timestamp uint64
	sentAt    int64
}

type delivery struct {
	id  uint64
	err error
}

type failedEnd struct {
	sentEnd
	err error
}

// SessionEnder updates timestamp of last message for each session
type SessionEnder struct {
	log             logger.Logger
	metrics         ender.Ender
	cleanupReg      registry.Registry
	timeout         int64
	deliveryTimeout int64
	commitHold      int64
	sessions        map[uint64]*session // map[sessionID]session
	timeCtrl        *timeController
	parts           uint64
	enabled         bool
	now             func() int64

	mu       sync.Mutex
	nextID   uint64
	inFlight map[uint64]sentEnd
	acks     []delivery
}

func New(log logger.Logger, metrics ender.Ender, cleanupReg registry.Registry, timeout int64, parts int, deliveryTimeout, commitHold time.Duration) (*SessionEnder, error) {
	return &SessionEnder{
		log:             log,
		metrics:         metrics,
		cleanupReg:      cleanupReg,
		timeout:         timeout,
		deliveryTimeout: deliveryTimeout.Milliseconds(),
		commitHold:      commitHold.Milliseconds(),
		sessions:        make(map[uint64]*session),
		timeCtrl:        NewTimeController(parts),
		parts:           uint64(parts), // ender uses all partitions by default
		enabled:         true,
		now:             func() int64 { return time.Now().UnixMilli() },
		inFlight:        make(map[uint64]sentEnd),
	}, nil
}

func sessionCtx(sessionID uint64) context.Context {
	return context.WithValue(context.Background(), "sessionID", fmt.Sprintf("%d", sessionID))
}

func (se *SessionEnder) Track(sessionID, timestamp uint64) func(error) {
	se.mu.Lock()
	se.nextID++
	id := se.nextID
	se.inFlight[id] = sentEnd{sessionID: sessionID, timestamp: timestamp, sentAt: se.now()}
	se.mu.Unlock()
	return func(err error) {
		se.mu.Lock()
		se.acks = append(se.acks, delivery{id: id, err: err})
		se.mu.Unlock()
	}
}

func (se *SessionEnder) ApplyDeliveries() {
	now := se.now()
	var delivered []uint64
	var failed []failedEnd
	var expired []sentEnd
	se.mu.Lock()
	for _, d := range se.acks {
		end, ok := se.inFlight[d.id]
		if !ok {
			continue
		}
		delete(se.inFlight, d.id)
		if d.err == nil {
			delivered = append(delivered, end.sessionID)
		} else {
			failed = append(failed, failedEnd{end, d.err})
		}
	}
	se.acks = nil
	if se.deliveryTimeout > 0 {
		for id, end := range se.inFlight {
			if now-end.sentAt >= se.deliveryTimeout {
				delete(se.inFlight, id)
				expired = append(expired, end)
			}
		}
	}
	inFlight := len(se.inFlight)
	se.mu.Unlock()

	for _, sessionID := range delivered {
		se.cleanupReg.Done(sessionID)
	}
	for _, f := range failed {
		se.metrics.IncreaseEndErrors(ender.StageDeliver, 1)
		se.log.Error(sessionCtx(f.sessionID), "sessionEnd was not delivered, will retry: %s", f.err)
		se.retryEnd(f.sentEnd, now)
	}
	for _, end := range expired {
		se.metrics.IncreaseEndErrors(ender.StageDeliverTimeout, 1)
		se.log.Error(sessionCtx(end.sessionID), "no delivery report for sessionEnd in %s, will retry",
			time.Duration(se.deliveryTimeout)*time.Millisecond)
		se.retryEnd(end, now)
	}

	retrying, released := se.updateHolds(now)
	se.metrics.SetPendingSessionEnds(ender.PendingInFlight, float64(inFlight))
	se.metrics.SetPendingSessionEnds(ender.PendingRetrying, float64(retrying))
	se.metrics.SetPendingSessionEnds(ender.PendingReleased, float64(released))
}

func (se *SessionEnder) retryEnd(end sentEnd, now int64) {
	sess, ok := se.sessions[end.sessionID]
	if !ok {
		sess = &session{lastUserTime: end.timestamp, isEnded: true}
		se.sessions[end.sessionID] = sess
		se.metrics.IncreaseActiveSessions()
	}
	markPending(sess, now)
}

func markPending(sess *session, now int64) {
	if !sess.emitPending {
		sess.emitPending = true
		sess.pendingSince = now
	}
}

func (se *SessionEnder) updateHolds(now int64) (retrying, released int) {
	for sessID, sess := range se.sessions {
		if !sess.emitPending {
			continue
		}
		if !sess.holdReleased && se.commitHold > 0 && now-sess.pendingSince >= se.commitHold {
			sess.holdReleased = true
			se.log.Error(sessionCtx(sessID), "sessionEnd still not emitted after %s, offsets are no longer held for it",
				time.Duration(se.commitHold)*time.Millisecond)
		}
		if sess.holdReleased {
			released++
		} else {
			retrying++
		}
	}
	return retrying, released
}

func (se *SessionEnder) Pending() int {
	se.mu.Lock()
	n := len(se.inFlight)
	se.mu.Unlock()
	for _, sess := range se.sessions {
		if sess.emitPending && !sess.holdReleased {
			n++
		}
	}
	return n
}

func (se *SessionEnder) Enable() {
	se.enabled = true
}

func (se *SessionEnder) Disable() {
	se.enabled = false
}

func (se *SessionEnder) ActivePartitions(parts []uint64) {
	activeParts := make(map[uint64]bool, 0)
	for _, p := range parts {
		activeParts[p] = true
	}
	removedSessions := 0
	for sessID := range se.sessions {
		if !activeParts[sessID%se.parts] {
			delete(se.sessions, sessID)
			se.metrics.DecreaseActiveSessions()
			removedSessions++
		}
	}
	se.metrics.IncreaseRebalanceEvictions(float64(removedSessions))
	se.mu.Lock()
	for id, end := range se.inFlight {
		if !activeParts[end.sessionID%se.parts] {
			delete(se.inFlight, id)
		}
	}
	se.mu.Unlock()
}

// UpdateSession save timestamp for new sessions and update for existing sessions
func (se *SessionEnder) UpdateSession(msg messages.Message) {
	var (
		sessionID      = msg.Meta().SessionID()
		batch          = msg.Meta().Batch()
		batchTimestamp = batch.Timestamp()
		msgTimestamp   = msg.Meta().Timestamp
		localTimestamp = se.now()
		isMobile       = messages.IsMobileType(msg.TypeID())
	)
	if isMobile {
		msgTimestamp = messages.GetTimestamp(msg)
	}
	if batchTimestamp == 0 {
		return
	}
	se.timeCtrl.UpdateTime(sessionID, batchTimestamp, localTimestamp)
	sess, ok := se.sessions[sessionID]
	if !ok {
		// Register new session
		sess = &session{
			lastTimestamp: batchTimestamp,
			lastUpdate:    localTimestamp,
			lastUserTime:  msgTimestamp, // last timestamp from user's machine
			isEnded:       false,
		}
		se.sessions[sessionID] = sess
		se.metrics.IncreaseActiveSessions()
		se.metrics.IncreaseTotalSessions()
		return
	}
	// Keep the highest user's timestamp for correct session duration value
	if msgTimestamp > sess.lastUserTime {
		sess.lastUserTime = msgTimestamp
	}
	// Keep information about the latest message for generating sessionEnd trigger
	if batchTimestamp > sess.lastTimestamp {
		sess.lastTimestamp = batchTimestamp
		sess.lastUpdate = localTimestamp
		sess.isEnded = false
	}
}

func (se *SessionEnder) HandleEndedSessions(handler EndedSessionHandler) {
	se.ApplyDeliveries()
	if !se.enabled {
		return
	}
	currTime := se.now()

	isSessionEnded := func(sessID uint64, sess *session) bool {
		if sess.isEnded {
			return true
		}
		batchTimeDiff := se.timeCtrl.LastBatchTimestamp(sessID) - sess.lastTimestamp
		// Finished according to batch timestamp and hasn't been updated for a long time.
		if (batchTimeDiff >= se.timeout) && (currTime-sess.lastUpdate >= se.timeout) {
			return true
		}
		// Not finished by batch timestamp but the partition hasn't been read for a long time.
		if (batchTimeDiff < se.timeout) && (currTime-se.timeCtrl.LastUpdateTimestamp(sessID) >= se.timeout) {
			return true
		}
		return false
	}

	// Find ended sessions
	endedCandidates := make(map[uint64]uint64, len(se.sessions)/2) // [sessionID]lastUserTime
	retry := make(map[uint64]bool)
	for sessID, sess := range se.sessions {
		if !isSessionEnded(sessID, sess) {
			continue
		}
		sess.isEnded = true
		endedCandidates[sessID] = sess.lastUserTime
		if sess.emitPending {
			retry[sessID] = true
		}
	}

	// Process ended sessions
	completed := handler(endedCandidates, retry)
	for sessID := range endedCandidates {
		if !completed[sessID] {
			markPending(se.sessions[sessID], currTime)
			continue
		}
		delete(se.sessions, sessID)
		se.metrics.DecreaseActiveSessions()
	}
}
