package messages

import (
	"fmt"
	"strings"
	"unicode/utf8"
)

type BatchType uint64

const (
	RawData BatchType = iota
	FullBatch
	PlayerBatch
	AssetsBatch
	DevtoolsBatch
	AnalyticsBatch
)

// BatchInfo represents common information for all messages inside data batch
type BatchInfo struct {
	sessionID uint64
	id        uint64
	topic     string
	partition uint64
	timestamp int64
	version   uint64
	dataTs    int64
	pageNo    uint64
}

func NewBatchInfo(sessID uint64, topic string, id, partition uint64, ts int64) *BatchInfo {
	return &BatchInfo{
		sessionID: sessID,
		id:        id,
		topic:     topic,
		partition: partition,
		timestamp: ts,
	}
}

func (b *BatchInfo) SessionID() uint64 {
	return b.sessionID
}

func (b *BatchInfo) ID() uint64 {
	return b.id
}

func (b *BatchInfo) Topic() string {
	return b.topic
}

func (b *BatchInfo) Timestamp() int64 {
	return b.timestamp
}

func (b *BatchInfo) DataTimestamp() int64 {
	return b.dataTs
}

func (b *BatchInfo) Version() uint64 {
	return b.version
}

func (b *BatchInfo) SetType(t BatchType) {
	b.version = uint64(t)
}

func (b *BatchInfo) Type() BatchType {
	return BatchType(b.version)
}

func (b *BatchInfo) PageNo() uint64 {
	return b.pageNo
}

func (b *BatchInfo) SetPageNo(p uint64) {
	b.pageNo = p
}

func (b *BatchInfo) Info() string {
	return fmt.Sprintf("session: %d, partition: %d, offset: %d, ver: %d", b.sessionID, b.partition, b.id, b.version)
}

type Message interface {
	Encode() []byte
	Decode() Message
	TypeID() int
	Meta() *message
	SessionID() uint64
	MsgID() uint64
	Time() uint64
}

type message struct {
	Timestamp uint64
	Index     uint64
	Url       string
	PageTitle string
	batch     *BatchInfo
}

func (m *message) Batch() *BatchInfo {
	return m.batch
}

func (m *message) Meta() *message {
	return m
}

func HasMeta(m Message) bool {
	return m.Meta().batch != nil
}

func (m *message) SetMeta(origin *message) {
	m.batch = origin.batch
	m.Timestamp = origin.Timestamp
	m.Index = origin.Index
	m.Url = origin.Url
	m.PageTitle = origin.PageTitle
}

const MaxCroppedLen = 8000

// CropString returns a copy (a slice would pin the original) that does not end mid-character (Postgres refuses invalid UTF-8).
func CropString(s string) string {
	if len(s) <= MaxCroppedLen {
		return s
	}
	end := MaxCroppedLen
	for end > MaxCroppedLen-utf8.UTFMax+1 && !utf8.RuneStart(s[end]) {
		end--
	}
	return strings.Clone(s[:end])
}

func (m *message) SessionID() uint64 {
	return m.batch.sessionID
}

func (m *message) MsgID() uint64 {
	return m.Meta().Index
}

func (m *message) Time() uint64 {
	return m.Meta().Timestamp
}

func (m *message) SetSessionID(sessID uint64) {
	if m.batch == nil {
		m.batch = &BatchInfo{}
	}
	m.batch.sessionID = sessID
}

func (m *message) SetBatchInfo(batch *BatchInfo) {
	m.batch = batch
}
