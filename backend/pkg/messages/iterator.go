package messages

import (
	"context"
	"fmt"
	"openreplay/backend/pkg/logger"
)

// MessageHandler processes one message using service logic
type MessageHandler func(Message)

// MessageIterator iterates by all messages in batch
type MessageIterator interface {
	Iterate(batchData []byte, batchInfo *BatchInfo)
}

var preFilterTypes = []int{
	MsgBatchMetadata, MsgTimestamp, MsgSessionStart,
	MsgSessionEnd, MsgSetPageLocation, MsgMobileBatchMeta,
	MsgPageEvent,
}

type messageIteratorImpl struct {
	log           logger.Logger
	filter        *TypeFilter // union(preFilter, handlerFilter)
	handlerFilter *TypeFilter
	preFilter     *TypeFilter
	reader        *messageReaderImpl
	handler       MessageHandler
	autoDecode    bool
	version       uint64
	size          uint64
	canSkip       bool
	broken        bool
	messageInfo   *message
	batchInfo     *BatchInfo
	titles        *pageTitles
	brokenStats   *brokenBatches
	zeroTsLogged  bool
}

func NewMessageIterator(log logger.Logger, messageHandler MessageHandler, messageFilter []int, autoDecode bool) MessageIterator {
	iter := &messageIteratorImpl{
		log:         log,
		handler:     messageHandler,
		autoDecode:  autoDecode,
		reader:      &messageReaderImpl{reader: NewBytesReader(nil)},
		titles:      NewPageTitles(),
		brokenStats: NewBrokenBatches(),
	}
	iter.preFilter = NewTypeFilter(preFilterTypes)
	if len(messageFilter) != 0 {
		iter.handlerFilter = NewTypeFilter(messageFilter)

		filter := NewTypeFilter(preFilterTypes)
		filter.Add(messageFilter)
		iter.filter = filter
	}
	return iter
}

func (i *messageIteratorImpl) prepareVars(batchInfo *BatchInfo) {
	i.batchInfo = batchInfo
	i.messageInfo = &message{batch: batchInfo, PageTitle: i.titles.Last(batchInfo.sessionID)}
	i.version = 0
	i.canSkip = false
	i.broken = false
	i.size = 0
	i.zeroTsLogged = false
}

func (i *messageIteratorImpl) Iterate(batchData []byte, batchInfo *BatchInfo) {
	ctx := context.WithValue(context.Background(), "sessionID", batchInfo.sessionID)

	endSignal := IsSessionEndSignal(batchData)
	endSkipped := false

	i.reader.Reset(batchData)
	if err := i.reader.Parse(i.filter); err != nil {
		i.brokenStats.Inc(batchInfo.sessionID, err.Error())
		return
	}

	// Prepare iterator before processing messages in batch
	i.prepareVars(batchInfo)

	for i.reader.Next() {
		msg := i.reader.Message()
		msgType := msg.TypeID()

		if !endSignal && (msgType == MsgSessionEnd || msgType == MsgMobileSessionEnd) {
			if !endSkipped {
				endSkipped = true
				i.log.Warn(ctx, "session end inside a batch, skipped, info: %s", i.batchInfo.Info())
			}
			continue
		}

		// Preprocess "system" messages
		if i.preFilter.Has(msgType) {
			decoded := msg.Decode()
			if decoded == nil {
				i.log.Error(ctx, "decode error, type: %d, reason: %s, info: %s",
					msgType, decodeFailReason(msg), i.batchInfo.Info())
				return
			}
			msg = transformDeprecated(decoded)
			if err := i.preprocessing(msg); err != nil {
				i.log.Error(ctx, "message preprocessing err: %s", err)
				return
			}
		}

		if i.handlerFilter != nil && !i.handlerFilter.Has(msg.TypeID()) {
			continue
		}

		if i.autoDecode {
			decoded := msg.Decode()
			if decoded == nil {
				i.log.Error(ctx, "decode error, type: %d, reason: %s, info: %s",
					msgType, decodeFailReason(msg), i.batchInfo.Info())
				return
			}
			msg = decoded
		}

		// Set meta information for message
		i.messageInfo.Index = msg.Meta().Index
		msg.Meta().SetMeta(i.messageInfo)

		// Update timestamp value for iOS message types
		if IsMobileType(msgType) {
			msgTime := i.getMobileTimestamp(msg)
			msg.Meta().Timestamp = msgTime
		}

		// Process message
		i.handler(msg)
	}
}

func (i *messageIteratorImpl) getMobileTimestamp(msg Message) uint64 {
	if raw, ok := msg.(*RawMessage); ok {
		return raw.MobileTimestamp()
	}
	return GetTimestamp(msg)
}

func (i *messageIteratorImpl) zeroTsLog(msgType string) {
	if i.zeroTsLogged {
		return
	}
	i.zeroTsLogged = true
	ctx := context.WithValue(context.Background(), "sessionID", i.batchInfo.sessionID)
	i.log.Warn(ctx, "zero timestamp in %s, info: %s", msgType, i.batchInfo.Info())
}

func (i *messageIteratorImpl) preprocessing(msg Message) error {
	switch m := msg.(type) {
	case *BatchMetadata:
		if i.messageInfo.Index > 1 { // Might be several 0-0 BatchMeta in a row without an error though
			return fmt.Errorf("batchMetadata found at the end of the batch, info: %s", i.batchInfo.Info())
		}
		if m.Version > 5 {
			return fmt.Errorf("incorrect batch version: %d, skip current batch, info: %s", i.version, i.batchInfo.Info())
		}
		i.messageInfo.Timestamp = uint64(m.Timestamp)
		if m.Timestamp == 0 {
			i.zeroTsLog("BatchMetadata")
		}
		i.messageInfo.Url = CropString(m.Location)
		i.version = m.Version
		i.batchInfo.version = m.Version
		i.batchInfo.dataTs = m.Timestamp
		i.batchInfo.pageNo = m.PageNo

	case *Timestamp:
		i.messageInfo.Timestamp = m.Timestamp
		if m.Timestamp == 0 {
			i.zeroTsLog("Timestamp")
		}

	case *SessionStart:
		i.messageInfo.Timestamp = m.Timestamp
		if m.Timestamp == 0 && !i.zeroTsLogged {
			i.zeroTsLog("SessionStart")
			ctx := context.WithValue(context.Background(), "sessionID", i.batchInfo.sessionID)
			i.log.Warn(ctx, "zero timestamp in SessionStart, project: %d, UA: %s, tracker: %s, info: %s",
				m.ProjectID, m.UserAgent, m.TrackerVersion, i.batchInfo.Info())
		}

	case *SessionEnd:
		i.messageInfo.Timestamp = m.Timestamp
		if m.Timestamp == 0 {
			i.zeroTsLog("SessionEnd")
		}
		i.titles.End(i.messageInfo.batch.sessionID)
		// Report and clear broken-batch stats accumulated for this session.
		if count, firstErr, ok := i.brokenStats.Pop(i.messageInfo.batch.sessionID); ok {
			ctx := context.WithValue(context.Background(), "sessionID", i.messageInfo.batch.sessionID)
			i.log.Warn(ctx, "session %d ended with %d broken batch(es), first error: %s, info: %s",
				i.messageInfo.batch.sessionID, count, firstErr, i.messageInfo.batch.Info())
		}

	case *SetPageLocation:
		title := CropString(m.DocumentTitle)
		i.messageInfo.Url = CropString(m.URL)
		i.messageInfo.PageTitle = title
		i.titles.Set(i.messageInfo.batch.sessionID, i.messageInfo.Url, title)

	case *PageEvent:
		if title := i.titles.ForURL(i.messageInfo.batch.sessionID, CropString(m.URL)); title != "" {
			i.messageInfo.PageTitle = title
		}

	case *MobileBatchMeta:
		if i.messageInfo.Index > 1 { // Might be several 0-0 BatchMeta in a row without an error though
			return fmt.Errorf("batchMeta found at the end of the batch, info: %s", i.batchInfo.Info())
		}
		i.messageInfo.Timestamp = m.Timestamp
		if m.Timestamp == 0 {
			i.zeroTsLog("MobileBatchMeta")
		}
	}
	return nil
}

func decodeFailReason(msg Message) string {
	if rm, ok := msg.(*RawMessage); ok && rm.decodeErr != nil {
		return rm.decodeErr.Error()
	}
	return "unknown"
}

func MessageHasSize(msgType uint64) bool {
	return msgType != 81
}

func IsSessionEndSignal(data []byte) bool {
	reader := NewBytesReader(data)
	msgType, err := reader.ReadUint()
	if err != nil || (msgType != MsgSessionEnd && msgType != MsgMobileSessionEnd) {
		return false
	}
	if _, err := ReadMessage(msgType, reader); err != nil {
		return false
	}
	return int(reader.Pointer()) == len(data)
}
