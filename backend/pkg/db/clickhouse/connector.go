package clickhouse

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"log"
	"openreplay/backend/pkg/logger"
	"reflect"
	"strings"
	"sync"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"

	"openreplay/backend/pkg/db/types"
	"openreplay/backend/pkg/hashid"
	"openreplay/backend/pkg/messages"
	"openreplay/backend/pkg/metrics/database"
	qtypes "openreplay/backend/pkg/queue/types"
	sdkmodel "openreplay/backend/pkg/sdk/model"
	"openreplay/backend/pkg/sessions"
	"openreplay/backend/pkg/url"
)

type OffsetCommitter interface {
	CommitOffsets(qtypes.Offsets) error
}

type Connector interface {
	InsertWebSession(session *sessions.Session) error
	InsertWebPageEvent(session *sessions.Session, msg *messages.PageEvent) error
	InsertWebClickEvent(session *sessions.Session, msg *messages.MouseClick) error
	InsertWebScrollEvent(session *sessions.Session, msg *messages.ScrollEvent) error
	InsertWebJSException(session *sessions.Session, msg *messages.JSException) error
	InsertWebPerformanceTrackAggr(session *sessions.Session, msg *messages.PerformanceTrackAggr) error
	InsertRequest(session *sessions.Session, msg *messages.NetworkRequest, savePayload bool) error
	InsertCustom(session *sessions.Session, msg *messages.CustomEvent) error
	InsertGraphQL(session *sessions.Session, msg *messages.GraphQL) error
	InsertIssue(session *sessions.Session, msg *messages.IssueEvent) error
	InsertWebInputDuration(session *sessions.Session, msg *messages.InputChange) error
	InsertMouseThrashing(session *sessions.Session, msg *messages.MouseThrashing) error
	InsertIncident(session *sessions.Session, msg *messages.Incident) error
	InsertTagTrigger(session *sessions.Session, msg *messages.TagTrigger) error
	InsertMobileSession(session *sessions.Session) error
	InsertMobileCustom(session *sessions.Session, msg *messages.MobileEvent) error
	InsertMobileClick(session *sessions.Session, msg *messages.MobileClickEvent) error
	InsertMobileSwipe(session *sessions.Session, msg *messages.MobileSwipeEvent) error
	InsertMobileInput(session *sessions.Session, msg *messages.MobileInputEvent) error
	InsertMobileRequest(session *sessions.Session, msg *messages.MobileNetworkCall, savePayload bool) error
	InsertMobileCrash(session *sessions.Session, msg *messages.MobileCrash) error
	InsertMobileIssue(session *sessions.Session, msg *messages.MobileIssueEvent) error
	InsertUser(user *sdkmodel.User) error
	InsertUserTombstone(projectID uint16, userID string) error
	InsertUserDistinctID(projectID uint16, distinctID, userID string) error
	Commit() error
	OnBatchEnd(topic string, partition int32, offset int64)
	TrackOffset(topic string, partition int32, offset int64)
	AddCommitter(committer OffsetCommitter)
	SetRowRefresher(table string, refresh func(rows [][]interface{}) [][]interface{})
	Stop() error
}

type task struct {
	seq       uint64
	bulks     []Batch
	snap      qtypes.Offsets
	flushedAt time.Time
}

func NewTask() *task {
	return &task{bulks: make([]Batch, 0, len(batches))}
}

type commitState struct {
	mu     sync.Mutex
	cond   *sync.Cond
	next   uint64
	done   map[uint64]*task
	closed bool
}

type connectorImpl struct {
	log             logger.Logger
	conn            driver.Conn
	metrics         database.Database
	mu              sync.Mutex
	flushMu         sync.Mutex
	batchSizeLimit  int
	batchBytesLimit int
	batches         map[string]Batch
	pending         qtypes.Offsets
	needToFlush     bool
	committers      []OffsetCommitter
	refreshers      map[string]func([][]interface{}) [][]interface{}
	seq             uint64 // last assigned task seq
	workerTask      chan *task
	inflight        chan struct{}
	quit            chan struct{}
	stopOnce        sync.Once
	workersWg       sync.WaitGroup
	commits         *commitState
	committerWg     sync.WaitGroup
}

func (c *connectorImpl) appendTo(name string, args ...interface{}) error {
	c.mu.Lock()
	b := c.batches[name]
	err := b.Append(args...)
	full := c.isFull(b)
	if full {
		c.needToFlush = true
	}
	c.mu.Unlock()
	if full {
		c.flush()
	}
	return err
}

func (c *connectorImpl) isFull(b Batch) bool {
	return b.Len() >= c.batchSizeLimit || (c.batchBytesLimit > 0 && b.Bytes() >= c.batchBytesLimit)
}

func NewConnector(log logger.Logger, conn driver.Conn, metrics database.Database, batchSizeLimit, batchBytesLimit, workerQueueDepth, sendWorkers int) (Connector, error) {
	switch {
	case conn == nil:
		return nil, errors.New("CH connection is required")
	case metrics == nil:
		return nil, errors.New("metrics is required")
	}
	if workerQueueDepth < 1 {
		workerQueueDepth = 1
	}
	if sendWorkers < 1 {
		sendWorkers = 1
	}

	cs := &commitState{
		next: 1,
		done: make(map[uint64]*task),
	}
	cs.cond = sync.NewCond(&cs.mu)
	maxInflight := workerQueueDepth + 2*sendWorkers

	c := &connectorImpl{
		log:             log,
		conn:            conn,
		metrics:         metrics,
		batchSizeLimit:  batchSizeLimit,
		batchBytesLimit: batchBytesLimit,
		batches:         make(map[string]Batch, len(batches)+1),
		pending:         make(qtypes.Offsets),
		workerTask:      make(chan *task, workerQueueDepth),
		inflight:        make(chan struct{}, maxInflight),
		quit:            make(chan struct{}),
		commits:         cs,
	}
	if err := c.prepare(); err != nil {
		return nil, err
	}
	c.workersWg.Add(sendWorkers)
	for i := 0; i < sendWorkers; i++ {
		go c.worker()
	}
	c.committerWg.Add(1)
	go c.runCommitter()
	return c, nil
}

var batches = map[string]string{
	"sessions":             "INSERT INTO experimental.sessions (session_id, project_id, user_id, user_uuid, user_os, user_os_version, user_device, user_device_type, user_country, user_state, user_city, datetime, duration, pages_count, events_count, errors_count, referrer, issue_types, tracker_version, user_browser, user_browser_version, metadata_1, metadata_2, metadata_3, metadata_4, metadata_5, metadata_6, metadata_7, metadata_8, metadata_9, metadata_10, platform, timezone, utm_source, utm_medium, utm_campaign, screen_width, screen_height) VALUES (?, ?, SUBSTR(?, 1, 8000), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, SUBSTR(?, 1, 8000), ?, ?, ?, ?, SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), ?, ?, ?, ?, ?, ?, ?)",
	"web_events":           `INSERT INTO product_analytics.events (session_id, project_id, event_id, "$event_name", created_at, "$time", distinct_id, "$device_id", "$user_id", "$auto_captured", "$device", "$os_version", "$os", "$browser", "$referrer", "$country", "$state", "$city", "$current_url", "$duration_s", error_id, issue_type, issue_id, "$screen_width", "$screen_height", "$properties", properties) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	"issues":               "INSERT INTO experimental.issues (project_id, issue_id, type, context_string) VALUES (?, ?, ?, ?)",
	"pa_users":             `INSERT INTO product_analytics.users (project_id, "$user_id", "$email", "$name", "$first_name", "$last_name", "$phone", "$avatar", properties, group_id1, group_id2, group_id3, group_id4, group_id5, group_id6, "$sdk_edition", "$sdk_version", "$current_url", "$initial_referrer", "$referring_domain", initial_utm_source, initial_utm_medium, initial_utm_campaign, "$country", "$state", "$city", "$or_api_endpoint", "$created_at", "$first_event_at", "$last_seen", _deleted_at, _is_deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	"pa_users_distinct_id": `INSERT INTO product_analytics.users_distinct_id (project_id, distinct_id, "$user_id") VALUES (?, ?, ?)`,
	"mobile_sessions":      "INSERT INTO experimental.sessions (session_id, project_id, user_id, user_uuid, user_os, user_os_version, user_device, user_device_type, user_country, user_state, user_city, datetime, duration, pages_count, events_count, errors_count, referrer, issue_types, tracker_version, user_browser, user_browser_version, metadata_1, metadata_2, metadata_3, metadata_4, metadata_5, metadata_6, metadata_7, metadata_8, metadata_9, metadata_10, platform, timezone) VALUES (?, ?, SUBSTR(?, 1, 8000), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, SUBSTR(?, 1, 8000), ?, ?, ?, ?, SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), SUBSTR(?, 1, 8000), ?, ?)",
	"mobile_events":        `INSERT INTO product_analytics.events (session_id, project_id, event_id, "$event_name", created_at, "$time", distinct_id, "$device_id", "$user_id", "$auto_captured", "$device", "$os_version", "$properties") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
}

func (c *connectorImpl) newBatch(name, query string) error {
	var batch Batch
	var err error
	if name == "pa_users" {
		batch, err = NewKeyedBatch(c.log, c.conn, c.metrics, name, query, c.batchSizeLimit, userKey)
	} else {
		batch, err = NewBatch(c.log, c.conn, c.metrics, name, query, c.batchSizeLimit)
	}
	if err != nil {
		return fmt.Errorf("can't create new batch: %s", err)
	}
	if refresh := c.refreshers[name]; refresh != nil {
		batch.(*batchImpl).refresh = refresh
	}
	c.batches[name] = batch
	return nil
}

func (c *connectorImpl) SetRowRefresher(table string, refresh func(rows [][]interface{}) [][]interface{}) {
	c.mu.Lock()
	if c.refreshers == nil {
		c.refreshers = make(map[string]func([][]interface{}) [][]interface{})
	}
	c.refreshers[table] = refresh
	if b, ok := c.batches[table]; ok {
		b.(*batchImpl).refresh = refresh
	}
	c.mu.Unlock()
}

func userKey(args []interface{}) string {
	return fmt.Sprintf("%v|%v", args[0], args[1])
}

func (c *connectorImpl) prepare() error {
	for table, query := range batches {
		if err := c.newBatch(table, query); err != nil {
			return fmt.Errorf("can't create %s batch: %s", table, err)
		}
	}
	return nil
}

func (c *connectorImpl) AddCommitter(committer OffsetCommitter) {
	c.mu.Lock()
	c.committers = append(c.committers, committer)
	c.mu.Unlock()
}

func (c *connectorImpl) TrackOffset(topic string, partition int32, offset int64) {
	c.mu.Lock()
	if c.pending[topic] == nil {
		c.pending[topic] = make(map[int32]int64)
	}
	c.pending[topic][partition] = offset
	c.needToFlush = true
	c.mu.Unlock()
}

func (c *connectorImpl) OnBatchEnd(topic string, partition int32, offset int64) {
	c.mu.Lock()
	if c.pending[topic] == nil {
		c.pending[topic] = make(map[int32]int64)
	}
	c.pending[topic][partition] = offset
	c.needToFlush = true
	full := false
	for _, b := range c.batches {
		if c.isFull(b) {
			full = true
			break
		}
	}
	c.mu.Unlock()
	if full {
		c.flush()
	}
}

func (c *connectorImpl) Commit() error {
	c.flush()
	return nil
}

func (c *connectorImpl) flush() {
	c.flushMu.Lock()
	defer c.flushMu.Unlock()
	c.mu.Lock()
	if !c.needToFlush {
		c.mu.Unlock()
		return
	}
	newTask := NewTask()
	for _, b := range c.batches {
		b.MarkFlushed()
		newTask.bulks = append(newTask.bulks, b)
	}
	c.batches = make(map[string]Batch, len(batches)+1)
	if err := c.prepare(); err != nil {
		log.Printf("can't prepare new CH batch set: %s", err)
	}
	newTask.snap = copyOffsets(c.pending)
	newTask.flushedAt = time.Now()
	c.seq++
	newTask.seq = c.seq
	c.needToFlush = false
	c.mu.Unlock()
	c.inflight <- struct{}{}
	c.workerTask <- newTask
	c.metrics.RecordCHQueueDepth(float64(len(c.workerTask)))
}

func copyOffsets(src qtypes.Offsets) qtypes.Offsets {
	if len(src) == 0 {
		return nil
	}
	out := make(qtypes.Offsets, len(src))
	for topic, parts := range src {
		m := make(map[int32]int64, len(parts))
		for p, off := range parts {
			m[p] = off
		}
		out[topic] = m
	}
	return out
}

func (c *connectorImpl) Stop() error {
	var err error
	c.stopOnce.Do(func() {
		// Flush whatever is still buffered while the workers are alive so the
		// final task is sent and its offsets committed before we tear down.
		c.flush()
		close(c.quit)
		c.workersWg.Wait()
		c.commits.mu.Lock()
		c.commits.closed = true
		c.commits.cond.Broadcast()
		c.commits.mu.Unlock()
		c.committerWg.Wait()
		err = c.conn.Close()
	})
	return err
}

func isCHNotEnoughSpace(err error) bool {
	var chErr *clickhouse.Exception
	if errors.As(err, &chErr) {
		return chErr.Code == 243
	}
	return false
}

var permanentDataErrorCodes = map[int32]bool{
	6:   true, // CANNOT_PARSE_TEXT
	26:  true, // CANNOT_PARSE_QUOTED_STRING
	27:  true, // CANNOT_PARSE_INPUT_ASSERTION_FAILED
	38:  true, // CANNOT_PARSE_DATE
	41:  true, // CANNOT_PARSE_DATETIME
	53:  true, // TYPE_MISMATCH
	69:  true, // ARGUMENT_OUT_OF_BOUND
	70:  true, // CANNOT_CONVERT_TYPE
	72:  true, // CANNOT_PARSE_NUMBER
	85:  true, // FORMAT_IS_NOT_SUITABLE_FOR_INPUT
	117: true, // INCORRECT_DATA
	321: true, // VALUE_IS_OUT_OF_RANGE_OF_DATA_TYPE
}

func isPermanentDataError(err error) bool {
	var chErr *clickhouse.Exception
	if errors.As(err, &chErr) {
		return permanentDataErrorCodes[chErr.Code]
	}
	return false
}

const (
	sendRetryBase   = 200 * time.Millisecond
	sendRetryMax    = 5 * time.Second
	maxSendAttempts = 10
)

func (c *connectorImpl) sendBulk(b Batch) {
	backoff := sendRetryBase
	for attempt := 1; ; attempt++ {
		err := b.Send()
		if err == nil {
			return
		}
		if isCHNotEnoughSpace(err) {
			log.Fatalf("FATAL_CH_NO_SPACE: ClickHouse code 243, restarting to limit data loss: %s", err)
		}
		if isPermanentDataError(err) {
			c.metrics.RecordBulkDroppedRows(float64(b.Len()), "ch", b.Table())
			log.Printf("BROKEN_BATCH_DROPPED: table=%s rows=%d, unparseable data, dropping batch: %s", b.Table(), b.Len(), err)
			return
		}
		if attempt >= maxSendAttempts {
			log.Fatalf("FATAL_CH_SEND: table=%s giving up after %d attempts, restarting: %s", b.Table(), attempt, err)
		}
		c.metrics.IncreaseBulkSendRetries("ch", b.Table())
		log.Printf("can't send batch (attempt %d): %s", attempt, err)
		time.Sleep(backoff)
		if backoff < sendRetryMax {
			backoff *= 2
			if backoff > sendRetryMax {
				backoff = sendRetryMax
			}
		}
	}
}

func (c *connectorImpl) sendBulks(t *task) {
	var wg sync.WaitGroup
	wg.Add(len(t.bulks))
	for _, b := range t.bulks {
		go func(b Batch) {
			defer wg.Done()
			c.sendBulk(b)
		}(b)
	}
	wg.Wait()
}

func (c *connectorImpl) commitOffsets(t *task) {
	if t.snap == nil {
		return
	}
	c.mu.Lock()
	committers := c.committers
	c.mu.Unlock()
	for _, committer := range committers {
		if err := committer.CommitOffsets(t.snap); err != nil {
			log.Printf("can't commit offsets: %s", err)
		}
	}
}

func (c *connectorImpl) worker() {
	defer c.workersWg.Done()
	for {
		select {
		case t := <-c.workerTask:
			c.sendBulks(t)
			c.markCompleted(t)
		case <-c.quit:
			// Send whatever is buffered, then stop.
			for {
				select {
				case t := <-c.workerTask:
					c.sendBulks(t)
					c.markCompleted(t)
				default:
					return
				}
			}
		}
	}
}

func (c *connectorImpl) markCompleted(t *task) {
	cs := c.commits
	cs.mu.Lock()
	cs.done[t.seq] = t
	cs.cond.Signal()
	cs.mu.Unlock()
}

func (c *connectorImpl) runCommitter() {
	defer c.committerWg.Done()
	cs := c.commits
	for {
		cs.mu.Lock()
		for cs.done[cs.next] == nil && !cs.closed {
			cs.cond.Wait()
		}
		var latest *task
		released := 0
		for {
			t := cs.done[cs.next]
			if t == nil {
				break
			}
			latest = t
			delete(cs.done, cs.next)
			cs.next++
			released++
		}
		closed := cs.closed
		drained := cs.done[cs.next] == nil
		cs.mu.Unlock()

		if latest != nil {
			c.commitOffsets(latest)
		}
		for i := 0; i < released; i++ {
			<-c.inflight
		}
		if closed && drained {
			return
		}
	}
}

func (c *connectorImpl) InsertWebSession(session *sessions.Session) (err error) {
	if session.Duration == nil {
		return errors.New("trying to insert session with nil duration")
	}
	if session.UserID != nil && *session.UserID == "" {
		session.UserID = nil
	}
	if session.UserAnonymousID != nil && *session.UserAnonymousID == "" {
		session.UserAnonymousID = nil
	}
	if err := c.appendTo("sessions",
		session.SessionID,
		uint16(session.ProjectID),
		session.UserID,
		session.UserUUID,
		session.UserOS,
		nullableString(session.UserOSVersion),
		nullableString(session.UserDevice),
		session.UserDeviceType,
		session.UserCountry,
		session.UserState,
		session.UserCity,
		datetime(session.Timestamp),
		uint32(*session.Duration),
		uint16(session.PagesCount),
		uint16(session.EventsCount),
		uint16(session.ErrorsCount),
		session.Referrer,
		session.IssueTypes,
		session.TrackerVersion,
		session.UserBrowser,
		nullableString(session.UserBrowserVersion),
		session.Metadata1,
		session.Metadata2,
		session.Metadata3,
		session.Metadata4,
		session.Metadata5,
		session.Metadata6,
		session.Metadata7,
		session.Metadata8,
		session.Metadata9,
		session.Metadata10,
		"web",
		session.Timezone,
		session.UtmSource,
		session.UtmMedium,
		session.UtmCampaign,
		session.ScreenWidth,
		session.ScreenHeight,
	); err != nil {
		c.checkError("sessions", err)
		return fmt.Errorf("can't append to sessions batch: %s", err)
	}
	return nil
}

func msToSeconds(ms uint64) uint16 {
	ms = (ms + 500) / 1000
	if ms > uint64(^uint16(0)) {
		return ^uint16(0) // ms exceeds uint16 limit
	}
	return uint16(ms)
}

func sanitizePayload(payload map[string]interface{}) map[string]interface{} {
	for key, value := range payload {
		if value == nil {
			delete(payload, key)
			continue
		}

		switch v := value.(type) {
		case string:
			if v == "" {
				delete(payload, key)
			}
		case int, int8, int16, int32, int64:
			if reflect.ValueOf(v).Int() == 0 {
				delete(payload, key)
			}
		case uint, uint8, uint16, uint32, uint64:
			if reflect.ValueOf(v).Uint() == 0 {
				delete(payload, key)
			}
		case float32, float64:
			if reflect.ValueOf(v).Float() == 0 {
				delete(payload, key)
			}
		}
	}
	return payload
}

func getDistinctID(session *sessions.Session) string {
	if session.UserID != nil && *session.UserID != "" {
		return *session.UserID
	}
	return session.UserUUID
}

var (
	defaultDurationS  *uint16 = nil
	defaultErrorID    string
	defaultIssueType  string
	defaultIssueID    string
	defaultProperties = "{}"
)

func (c *connectorImpl) InsertWebInputDuration(session *sessions.Session, msg *messages.InputChange) error {
	if msg.Label == "" {
		return nil
	}
	if msg.HesitationTime > 2147483647 {
		msg.HesitationTime = 0
	}
	if msg.InputDuration > 2147483647 {
		msg.InputDuration = 0
	}
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"label":            msg.Label,
		"hesitation_time":  nullableUint32(uint32(msg.HesitationTime)),
		"user_device":      session.UserDevice,
		"user_device_type": session.UserDeviceType,
		"page_title":       strings.TrimSpace(msg.PageTitle),
	}))
	if err != nil {
		return fmt.Errorf("can't marshal input event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("web_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"INPUT",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		session.UserOS,
		session.UserBrowser,
		session.Referrer,
		session.UserCountry,
		session.UserState,
		session.UserCity,
		cropString(msg.Url),
		nullableUint16(msToSeconds(uint64(msg.InputDuration))),
		defaultErrorID,
		defaultIssueType,
		defaultIssueID,
		session.ScreenWidth,
		session.ScreenHeight,
		jsonString,
		defaultProperties,
	); err != nil {
		c.checkError("inputs", err)
		return fmt.Errorf("can't append to inputs batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertMouseThrashing(session *sessions.Session, msg *messages.MouseThrashing) error {
	issueID := hashid.MouseThrashingID(session.ProjectID, session.SessionID, msg.Timestamp)
	host, path, hostpath, err := extractUrlParts(msg.Url)
	if err != nil {
		return fmt.Errorf("can't extract url parts: %s", err)
	}
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"issue_type":       "mouse_thrashing",
		"url":              cropString(msg.Url),
		"url_host":         host,
		"url_path":         path,
		"url_hostpath":     hostpath,
		"user_device":      session.UserDevice,
		"user_device_type": session.UserDeviceType,
		"page_title":       strings.TrimSpace(msg.PageTitle),
	}))
	if err != nil {
		return fmt.Errorf("can't marshal issue event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("web_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"ISSUE",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		session.UserOS,
		session.UserBrowser,
		session.Referrer,
		session.UserCountry,
		session.UserState,
		session.UserCity,
		cropString(msg.Url),
		defaultDurationS,
		defaultErrorID,
		"mouse_thrashing",
		issueID,
		session.ScreenWidth,
		session.ScreenHeight,
		jsonString,
		defaultProperties,
	); err != nil {
		c.checkError("issuesEvents", err)
		return fmt.Errorf("can't append to issuesEvents batch: %s", err)
	}
	if err := c.appendTo("issues",
		uint16(session.ProjectID),
		issueID,
		"mouse_thrashing",
		cropString(msg.Url),
	); err != nil {
		c.checkError("issues", err)
		return fmt.Errorf("can't append to issues batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertIssue(session *sessions.Session, msg *messages.IssueEvent) error {
	issueID := hashid.IssueID(session.ProjectID, msg)
	// Check issue type before insert to avoid panic from clickhouse lib
	switch msg.Type {
	case "click_rage", "dead_click", "excessive_scrolling", "bad_request", "missing_resource", "memory", "cpu", "slow_resource", "slow_page_load", "crash", "ml_cpu", "ml_memory", "ml_dead_click", "ml_click_rage", "ml_mouse_thrashing", "ml_excessive_scrolling", "ml_slow_resources", "custom", "js_exception", "mouse_thrashing", "app_crash":
	default:
		return fmt.Errorf("unknown issueType: %s", msg.Type)
	}
	host, path, hostpath, err := extractUrlParts(msg.Url)
	if err != nil {
		return fmt.Errorf("can't extract url parts: %s", err)
	}
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"issue_type":       msg.Type,
		"url":              cropString(msg.Url),
		"url_host":         host,
		"url_path":         path,
		"url_hostpath":     hostpath,
		"user_device":      session.UserDevice,
		"user_device_type": session.UserDeviceType,
		"page_title":       strings.TrimSpace(msg.PageTitle),
		"payload":          msg.Payload,
		"context_string":   msg.ContextString,
	}))
	if err != nil {
		return fmt.Errorf("can't marshal issue event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("web_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"ISSUE",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		session.UserOS,
		session.UserBrowser,
		session.Referrer,
		session.UserCountry,
		session.UserState,
		session.UserCity,
		cropString(msg.Url),
		defaultDurationS,
		defaultErrorID,
		msg.Type,
		issueID,
		session.ScreenWidth,
		session.ScreenHeight,
		jsonString,
		defaultProperties,
	); err != nil {
		c.checkError("issuesEvents", err)
		return fmt.Errorf("can't append to issuesEvents batch: %s", err)
	}
	if err := c.appendTo("issues",
		uint16(session.ProjectID),
		issueID,
		msg.Type,
		msg.ContextString,
	); err != nil {
		c.checkError("issues", err)
		return fmt.Errorf("can't append to issues batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertWebPageEvent(session *sessions.Session, msg *messages.PageEvent) error {
	host, path, hostpath, err := extractUrlParts(msg.URL)
	if err != nil {
		return fmt.Errorf("can't extract url parts: %s", err)
	}
	ttfb := nullableUint16(0)
	if msg.ResponseStart >= msg.RequestStart {
		ttfb = nullableUint16(uint16(msg.ResponseStart - msg.RequestStart))
	}
	ttlb := nullableUint16(0)
	if msg.ResponseEnd >= msg.RequestStart {
		ttlb = nullableUint16(uint16(msg.ResponseEnd - msg.RequestStart))
	}
	responseTime := nullableUint16(0)
	if msg.ResponseEnd >= msg.ResponseStart {
		responseTime = nullableUint16(uint16(msg.ResponseEnd - msg.ResponseStart))
	}
	domBuildingTime := nullableUint16(0)
	if msg.DomContentLoadedEventStart >= msg.ResponseEnd {
		domBuildingTime = nullableUint16(uint16(msg.DomContentLoadedEventStart - msg.ResponseEnd))
	}
	domContentLoadedEventTime := nullableUint16(0)
	if msg.DomContentLoadedEventEnd >= msg.DomContentLoadedEventStart {
		domContentLoadedEventTime = nullableUint16(uint16(msg.DomContentLoadedEventEnd - msg.DomContentLoadedEventStart))
	}
	loadEventTime := nullableUint16(0)
	if msg.LoadEventEnd >= msg.LoadEventStart {
		loadEventTime = nullableUint16(uint16(msg.LoadEventEnd - msg.LoadEventStart))
	}
	payload := map[string]interface{}{
		"request_start":                  nullableUint16(uint16(msg.RequestStart)),
		"response_start":                 nullableUint16(uint16(msg.ResponseStart)),
		"response_end":                   nullableUint16(uint16(msg.ResponseEnd)),
		"dom_content_loaded_event_start": nullableUint16(uint16(msg.DomContentLoadedEventStart)),
		"dom_content_loaded_event_end":   nullableUint16(uint16(msg.DomContentLoadedEventEnd)),
		"load_event_start":               nullableUint16(uint16(msg.LoadEventStart)),
		"load_event_end":                 nullableUint16(uint16(msg.LoadEventEnd)),
		"first_paint":                    nullableUint16(uint16(msg.FirstPaint)),
		"first_contentful_paint_time":    nullableUint16(uint16(msg.FirstContentfulPaint)),
		"speed_index":                    nullableUint16(uint16(msg.SpeedIndex)),
		"visually_complete":              nullableUint16(uint16(msg.VisuallyComplete)),
		"time_to_interactive":            nullableUint16(uint16(msg.TimeToInteractive)),
		"url":                            cropString(msg.URL),
		"url_host":                       host,
		"url_path":                       path,
		"url_hostpath":                   hostpath,
		"ttfb":                           ttfb,
		"ttlb":                           ttlb,
		"response_time":                  responseTime,
		"dom_building_time":              domBuildingTime,
		"dom_content_loaded_event_time":  domContentLoadedEventTime,
		"load_event_time":                loadEventTime,
		"user_device":                    session.UserDevice,
		"user_device_type":               session.UserDeviceType,
		"page_title":                     strings.TrimSpace(msg.PageTitle),
		"web_vitals":                     msg.WebVitals,
	}
	if len(msg.WebVitals) > 0 {
		webVitals := map[string]interface{}{}
		if err := json.Unmarshal([]byte(msg.WebVitals), &webVitals); err == nil && jsonFitsClickHouse(webVitals) {
			for key, value := range webVitals {
				payload[strings.ToLower(key)] = value
			}
		}
	}
	jsonString, err := json.Marshal(sanitizePayload(payload))
	if err != nil {
		return fmt.Errorf("can't marshal page event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("web_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"LOCATION",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		session.UserOS,
		session.UserBrowser,
		session.Referrer,
		session.UserCountry,
		session.UserState,
		session.UserCity,
		cropString(msg.URL),
		defaultDurationS,
		defaultErrorID,
		defaultIssueType,
		defaultIssueID,
		session.ScreenWidth,
		session.ScreenHeight,
		jsonString,
		defaultProperties,
	); err != nil {
		c.checkError("pages", err)
		return fmt.Errorf("can't append to pages batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertWebClickEvent(session *sessions.Session, msg *messages.MouseClick) error {
	if msg.Label == "" {
		return nil
	}
	var nX *float32 = nil
	var nY *float32 = nil
	if msg.NormalizedX != 101 && msg.NormalizedY != 101 {
		// To support previous versions of tracker
		if msg.NormalizedX <= 100 && msg.NormalizedY <= 100 {
			msg.NormalizedX *= 100
			msg.NormalizedY *= 100
		}
		normalizedX := float32(msg.NormalizedX) / 100.0
		normalizedY := float32(msg.NormalizedY) / 100.0
		nXVal := normalizedX
		nX = &nXVal
		nYVal := normalizedY
		nY = &nYVal
	}
	host, path, hostpath, err := extractUrlParts(msg.Url)
	if err != nil {
		return fmt.Errorf("can't extract url parts: %s", err)
	}
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"label":            msg.Label,
		"hesitation_time":  nullableUint32(uint32(msg.HesitationTime)),
		"selector":         msg.Selector,
		"normalized_x":     nX,
		"normalized_y":     nY,
		"url":              cropString(msg.Url),
		"url_host":         host,
		"url_path":         path,
		"url_hostpath":     hostpath,
		"user_device":      session.UserDevice,
		"user_device_type": session.UserDeviceType,
		"page_title":       strings.TrimSpace(msg.PageTitle),
	}))
	if err != nil {
		return fmt.Errorf("can't marshal click event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("web_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"CLICK",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		session.UserOS,
		session.UserBrowser,
		session.Referrer,
		session.UserCountry,
		session.UserState,
		session.UserCity,
		cropString(msg.Url),
		defaultDurationS,
		defaultErrorID,
		defaultIssueType,
		defaultIssueID,
		session.ScreenWidth,
		session.ScreenHeight,
		jsonString,
		defaultProperties,
	); err != nil {
		c.checkError("clicks", err)
		return fmt.Errorf("can't append to clicks batch: %s", err)
	}
	return nil
}

// scrollFoldPct is the share of the page visible without scrolling.
func scrollFoldPct(pageHeight, viewportHeight uint64) uint64 {
	if pageHeight == 0 || viewportHeight >= pageHeight {
		return 100
	}
	return (viewportHeight*100 + pageHeight/2) / pageHeight
}

func (c *connectorImpl) InsertWebScrollEvent(session *sessions.Session, msg *messages.ScrollEvent) error {
	host, path, hostpath, err := extractUrlParts(msg.Url)
	if err != nil {
		return fmt.Errorf("can't extract url parts: %s", err)
	}
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"depth_pct":        min(msg.Percent, 100),
		"fold_pct":         scrollFoldPct(msg.PageHeight, msg.ViewportHeight),
		"page_height":      msg.PageHeight,
		"viewport_height":  msg.ViewportHeight,
		"url":              cropString(msg.Url),
		"url_host":         host,
		"url_path":         path,
		"url_hostpath":     hostpath,
		"user_device":      session.UserDevice,
		"user_device_type": session.UserDeviceType,
		"page_title":       strings.TrimSpace(msg.PageTitle),
	}))
	if err != nil {
		return fmt.Errorf("can't marshal scroll event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("web_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"SCROLL",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		session.UserOS,
		session.UserBrowser,
		session.Referrer,
		session.UserCountry,
		session.UserState,
		session.UserCity,
		cropString(msg.Url),
		defaultDurationS,
		defaultErrorID,
		defaultIssueType,
		defaultIssueID,
		session.ScreenWidth,
		session.ScreenHeight,
		jsonString,
		defaultProperties,
	); err != nil {
		c.checkError("scrolls", err)
		return fmt.Errorf("can't append to scrolls batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertWebJSException(session *sessions.Session, msg *messages.JSException) error {
	msgID, _ := types.GenerateID(msg, session.ProjectID)
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"source":           types.JsExceptionType,
		"name":             nullableString(msg.Name),
		"message":          msg.Message,
		"payload":          msg.Payload,
		"user_device":      session.UserDevice,
		"user_device_type": session.UserDeviceType,
		"page_title":       strings.TrimSpace(msg.PageTitle),
	}))
	if err != nil {
		return fmt.Errorf("can't marshal error event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("web_events",
		session.SessionID,
		uint16(session.ProjectID),
		types.GenerateUUID(msg, session.SessionID),
		"ERROR",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		session.UserOS,
		session.UserBrowser,
		session.Referrer,
		session.UserCountry,
		session.UserState,
		session.UserCity,
		cropString(msg.Url),
		defaultDurationS,
		msgID,
		defaultIssueType,
		defaultIssueID,
		session.ScreenWidth,
		session.ScreenHeight,
		jsonString,
		defaultProperties,
	); err != nil {
		c.checkError("errors", err)
		return fmt.Errorf("can't append to errors batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertWebPerformanceTrackAggr(session *sessions.Session, msg *messages.PerformanceTrackAggr) error {
	var timestamp = (msg.TimestampStart + msg.TimestampEnd) / 2
	host, path, hostpath, err := extractUrlParts(msg.Url)
	if err != nil {
		return fmt.Errorf("can't extract url parts: %s", err)
	}
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"url":                    cropString(msg.Url),
		"url_host":               host,
		"url_path":               path,
		"url_hostpath":           hostpath,
		"min_fps":                uint8(msg.MinFPS),
		"avg_fps":                uint8(msg.AvgFPS),
		"max_fps":                uint8(msg.MaxFPS),
		"min_cpu":                uint8(msg.MinCPU),
		"avg_cpu":                uint8(msg.AvgCPU),
		"max_cpu":                uint8(msg.MaxCPU),
		"min_total_js_heap_size": msg.MinTotalJSHeapSize,
		"avg_total_js_heap_size": msg.AvgTotalJSHeapSize,
		"max_total_js_heap_size": msg.MaxTotalJSHeapSize,
		"min_used_js_heap_size":  msg.MinUsedJSHeapSize,
		"avg_used_js_heap_size":  msg.AvgUsedJSHeapSize,
		"max_used_js_heap_size":  msg.MaxUsedJSHeapSize,
		"user_device":            session.UserDevice,
		"user_device_type":       session.UserDeviceType,
		"page_title":             strings.TrimSpace(msg.PageTitle),
	}))
	if err != nil {
		return fmt.Errorf("can't marshal performance event: %s", err)
	}
	eventTime := datetime(timestamp)
	if err := c.appendTo("web_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"PERFORMANCE",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		session.UserOS,
		session.UserBrowser,
		session.Referrer,
		session.UserCountry,
		session.UserState,
		session.UserCity,
		cropString(msg.Url),
		defaultDurationS,
		defaultErrorID,
		defaultIssueType,
		defaultIssueID,
		session.ScreenWidth,
		session.ScreenHeight,
		jsonString,
		defaultProperties,
	); err != nil {
		c.checkError("performance", err)
		return fmt.Errorf("can't append to performance batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertRequest(session *sessions.Session, msg *messages.NetworkRequest, savePayload bool) error {
	urlMethod := url.EnsureMethod(msg.Method)
	if urlMethod == "" {
		return fmt.Errorf("can't parse http method. sess: %d, method: %s", session.SessionID, msg.Method)
	}
	var request, response *string
	if savePayload {
		request = &msg.Request
		response = &msg.Response
	}
	host, path, hostpath, err := extractUrlParts(msg.URL)
	if err != nil {
		return fmt.Errorf("can't extract url parts: %s", err)
	}
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"request_body":     cropStringPtr(request),
		"response_body":    cropStringPtr(response),
		"status":           uint16(msg.Status),
		"method":           url.EnsureMethod(msg.Method),
		"success":          msg.Status < 400,
		"transfer_size":    uint32(msg.TransferredBodySize),
		"url":              cropString(msg.URL),
		"url_host":         host,
		"url_path":         path,
		"url_hostpath":     hostpath,
		"user_device":      session.UserDevice,
		"user_device_type": session.UserDeviceType,
		"page_title":       strings.TrimSpace(msg.PageTitle),
	}))
	if err != nil {
		return fmt.Errorf("can't marshal request event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("web_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"REQUEST",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		session.UserOS,
		session.UserBrowser,
		session.Referrer,
		session.UserCountry,
		session.UserState,
		session.UserCity,
		cropString(msg.URL),
		nullableUint16(msToSeconds(msg.Duration)),
		defaultErrorID,
		defaultIssueType,
		defaultIssueID,
		session.ScreenWidth,
		session.ScreenHeight,
		jsonString,
		defaultProperties,
	); err != nil {
		c.checkError("requests", err)
		return fmt.Errorf("can't append to requests batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertCustom(session *sessions.Session, msg *messages.CustomEvent) error {
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"user_device":      session.UserDevice,
		"user_device_type": session.UserDeviceType,
		"page_title":       strings.TrimSpace(msg.PageTitle),
	}))
	if err != nil {
		return fmt.Errorf("can't marshal custom event: %s", err)
	}
	customPayload := make(map[string]interface{})
	if err := json.Unmarshal([]byte(msg.Payload), &customPayload); err != nil || !jsonFitsClickHouse(customPayload) {
		customPayload = map[string]interface{}{
			"payload": msg.Payload,
		}
	}
	customPayloadString, err := json.Marshal(customPayload)
	if err != nil {
		log.Printf("can't marshal custom event payload into object: %s", err)
	}

	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("web_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		cropString(msg.Name),
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		false,
		session.Platform,
		session.UserOSVersion,
		session.UserOS,
		session.UserBrowser,
		session.Referrer,
		session.UserCountry,
		session.UserState,
		session.UserCity,
		cropString(msg.Url),
		defaultDurationS,
		defaultErrorID,
		defaultIssueType,
		defaultIssueID,
		session.ScreenWidth,
		session.ScreenHeight,
		jsonString,          // $properties
		customPayloadString, // properties
	); err != nil {
		c.checkError("custom", err)
		return fmt.Errorf("can't append to custom batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertGraphQL(session *sessions.Session, msg *messages.GraphQL) error {
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"name":             msg.OperationName,
		"request_body":     cropStringPtr(nullableString(msg.Variables)),
		"response_body":    cropStringPtr(nullableString(msg.Response)),
		"user_device":      session.UserDevice,
		"user_device_type": session.UserDeviceType,
		"page_title":       strings.TrimSpace(msg.PageTitle),
	}))
	if err != nil {
		return fmt.Errorf("can't marshal graphql event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("web_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"GRAPHQL",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		session.UserOS,
		session.UserBrowser,
		session.Referrer,
		session.UserCountry,
		session.UserState,
		session.UserCity,
		cropString(msg.Url),
		defaultDurationS,
		defaultErrorID,
		defaultIssueType,
		defaultIssueID,
		session.ScreenWidth,
		session.ScreenHeight,
		jsonString,
		defaultProperties,
	); err != nil {
		c.checkError("graphql", err)
		return fmt.Errorf("can't append to graphql batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertIncident(session *sessions.Session, msg *messages.Incident) error {
	fakeMsg := &messages.IssueEvent{
		Type: types.IncidentType,
	}
	issueID := hashid.IssueID(session.ProjectID, fakeMsg)
	host, path, hostpath, err := extractUrlParts(msg.Url)
	if err != nil {
		return fmt.Errorf("can't extract url parts: %s", err)
	}
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"issue_type":       fakeMsg.Type,
		"url":              cropString(msg.Url),
		"url_host":         host,
		"url_path":         path,
		"url_hostpath":     hostpath,
		"user_device":      session.UserDevice,
		"user_device_type": session.UserDeviceType,
		"page_title":       strings.TrimSpace(msg.PageTitle),
		"label":            msg.Label,
		"start_time":       msg.StartTime,
		"end_time":         msg.EndTime,
	}))
	if err != nil {
		return fmt.Errorf("can't marshal issue event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("web_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"ISSUE",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		session.UserOS,
		session.UserBrowser,
		session.Referrer,
		session.UserCountry,
		session.UserState,
		session.UserCity,
		cropString(msg.Url),
		defaultDurationS,
		defaultErrorID,
		fakeMsg.Type,
		issueID,
		session.ScreenWidth,
		session.ScreenHeight,
		jsonString,
		defaultProperties,
	); err != nil {
		c.checkError("issuesEvents", err)
		return fmt.Errorf("can't append to issuesEvents batch: %s", err)
	}
	if err := c.appendTo("issues",
		uint16(session.ProjectID),
		issueID,
		fakeMsg.Type,
		fakeMsg.ContextString,
	); err != nil {
		c.checkError("issues", err)
		return fmt.Errorf("can't append to issues batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertTagTrigger(session *sessions.Session, msg *messages.TagTrigger) error {
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"tag_id": msg.TagId,
	}))
	if err != nil {
		return fmt.Errorf("can't marshal tagTriggers event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("web_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"TAG_TRIGGER",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		session.UserOS,
		session.UserBrowser,
		session.Referrer,
		session.UserCountry,
		session.UserState,
		session.UserCity,
		cropString(msg.Url),
		defaultDurationS,
		defaultErrorID,
		defaultIssueType,
		defaultIssueID,
		session.ScreenWidth,
		session.ScreenHeight,
		jsonString,
		defaultProperties,
	); err != nil {
		c.checkError("tagTriggers", err)
		return fmt.Errorf("can't append to tagTriggers batch: %s", err)
	}
	return nil
}

// Mobile events

func (c *connectorImpl) InsertMobileSession(session *sessions.Session) error {
	if session.Duration == nil {
		return errors.New("trying to insert mobile session with nil duration")
	}
	if err := c.appendTo("mobile_sessions",
		session.SessionID,
		uint16(session.ProjectID),
		session.UserID,
		session.UserUUID,
		session.UserOS,
		nullableString(session.UserOSVersion),
		nullableString(session.UserDevice),
		session.UserDeviceType,
		session.UserCountry,
		session.UserState,
		session.UserCity,
		datetime(session.Timestamp),
		uint32(*session.Duration),
		uint16(session.PagesCount),
		uint16(session.EventsCount),
		uint16(session.ErrorsCount),
		session.Referrer,
		session.IssueTypes,
		session.TrackerVersion,
		session.UserBrowser,
		nullableString(session.UserBrowserVersion),
		session.Metadata1,
		session.Metadata2,
		session.Metadata3,
		session.Metadata4,
		session.Metadata5,
		session.Metadata6,
		session.Metadata7,
		session.Metadata8,
		session.Metadata9,
		session.Metadata10,
		"mobile",
		session.Timezone,
	); err != nil {
		c.checkError("mobile_sessions", err)
		return fmt.Errorf("can't append to sessions batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertMobileCustom(session *sessions.Session, msg *messages.MobileEvent) error {
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"name":             msg.Name,
		"payload":          msg.Payload,
		"user_device":      session.UserDevice,
		"user_device_type": session.UserDeviceType,
	}))
	if err != nil {
		return fmt.Errorf("can't marshal mobile custom event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("mobile_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"CUSTOM",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		jsonString,
	); err != nil {
		c.checkError("mobile_custom", err)
		return fmt.Errorf("can't append to mobile custom batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertMobileClick(session *sessions.Session, msg *messages.MobileClickEvent) error {
	if msg.Label == "" {
		return nil
	}
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"label":            msg.Label,
		"user_device":      session.UserDevice,
		"user_device_type": session.UserDeviceType,
	}))
	if err != nil {
		return fmt.Errorf("can't marshal mobile clicks event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("mobile_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"TAP",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		jsonString,
	); err != nil {
		c.checkError("mobile_clicks", err)
		return fmt.Errorf("can't append to mobile clicks batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertMobileSwipe(session *sessions.Session, msg *messages.MobileSwipeEvent) error {
	if msg.Label == "" {
		return nil
	}
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"label":            msg.Label,
		"direction":        nullableString(msg.Direction),
		"user_device":      session.UserDevice,
		"user_device_type": session.UserDeviceType,
	}))
	if err != nil {
		return fmt.Errorf("can't marshal mobile swipe event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("mobile_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"SWIPE",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		jsonString,
	); err != nil {
		c.checkError("mobile_swipes", err)
		return fmt.Errorf("can't append to mobile swipe batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertMobileInput(session *sessions.Session, msg *messages.MobileInputEvent) error {
	if msg.Label == "" {
		return nil
	}
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"label":            msg.Label,
		"user_device":      session.UserDevice,
		"user_device_type": session.UserDeviceType,
	}))
	if err != nil {
		return fmt.Errorf("can't marshal mobile input event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("mobile_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"INPUT",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		jsonString,
	); err != nil {
		c.checkError("mobile_inputs", err)
		return fmt.Errorf("can't append to mobile inputs batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertMobileRequest(session *sessions.Session, msg *messages.MobileNetworkCall, savePayload bool) error {
	urlMethod := url.EnsureMethod(msg.Method)
	if urlMethod == "" {
		return fmt.Errorf("can't parse http method. sess: %d, method: %s", session.SessionID, msg.Method)
	}
	var request, response *string
	if savePayload {
		request = &msg.Request
		response = &msg.Response
	}
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"url":              cropString(msg.URL),
		"request_body":     cropStringPtr(request),
		"response_body":    cropStringPtr(response),
		"status":           uint16(msg.Status),
		"method":           url.EnsureMethod(msg.Method),
		"duration":         uint16(msg.Duration),
		"success":          msg.Status < 400,
		"user_device":      session.UserDevice,
		"user_device_type": session.UserDeviceType,
	}))
	if err != nil {
		return fmt.Errorf("can't marshal mobile request event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("mobile_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"REQUEST",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		jsonString,
	); err != nil {
		c.checkError("mobile_requests", err)
		return fmt.Errorf("can't append to mobile requests batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertMobileCrash(session *sessions.Session, msg *messages.MobileCrash) error {
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"name":             msg.Name,
		"reason":           msg.Reason,
		"stacktrace":       msg.Stacktrace,
		"user_device":      session.UserDevice,
		"user_device_type": session.UserDeviceType,
	}))
	if err != nil {
		return fmt.Errorf("can't marshal mobile crash event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("mobile_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"CRASH",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		jsonString,
	); err != nil {
		c.checkError("mobile_crashes", err)
		return fmt.Errorf("can't append to mobile crashs batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertMobileIssue(session *sessions.Session, msg *messages.MobileIssueEvent) error {
	jsonString, err := json.Marshal(sanitizePayload(map[string]interface{}{
		"context_string":   msg.ContextString,
		"context":          msg.Context,
		"payload":          msg.Payload,
		"user_device":      session.UserDevice,
		"user_device_type": session.UserDeviceType,
	}))
	if err != nil {
		return fmt.Errorf("can't marshal mobile issue event: %s", err)
	}
	eventTime := datetime(msg.Timestamp)
	if err := c.appendTo("mobile_events",
		session.SessionID,
		uint16(session.ProjectID),
		getUUID(msg),
		"ISSUE",
		eventTime,
		eventTime.Unix(),
		getDistinctID(session),
		session.UserUUID,
		session.UserID,
		true,
		session.Platform,
		session.UserOSVersion,
		jsonString,
	); err != nil {
		c.checkError("mobile_issues", err)
		return fmt.Errorf("can't append to mobile issue batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) checkError(name string, err error) {
	if !errors.Is(err, clickhouse.ErrBatchAlreadySent) {
		log.Printf("can't create %s batch after failed append operation: %s", name, err)
	}
}

func extractUrlParts(fullUrl string) (string, string, string, error) {
	host, path, query, err := url.GetURLParts(strings.ToLower(cropString(fullUrl)))
	if err != nil {
		return "", "", "", err
	}
	pathQuery := path
	if query != "" {
		pathQuery += "?" + query
	}
	return cropString(host), cropString(pathQuery), cropString(host + pathQuery), nil
}

func getUUID(m messages.Message) string {
	hash := fnv.New128a()
	hash.Write(uint64ToBytes(m.SessionID()))
	hash.Write(uint64ToBytes(m.MsgID()))
	hash.Write(uint64ToBytes(uint64(m.TypeID())))
	if m.MsgID() == 1 && m.Time() == 0 {
		// Temp fix to make an uniq backend message ID
		hash.Write(uint64ToBytes(uint64(time.Now().UnixMilli())))
	}
	uuidObj, err := uuid.FromBytes(hash.Sum(nil))
	if err != nil {
		fmt.Printf("can't create uuid from bytes: %s", err)
		uuidObj = uuid.New()
	}
	return uuidObj.String()
}

func uint64ToBytes(num uint64) []byte {
	buf := make([]byte, 8)
	binary.BigEndian.PutUint64(buf, num)
	return buf
}

func cropString(s string) string {
	if len(s) > 8000 {
		return strings.Clone(s[:8000])
	}
	return s
}

func cropStringPtr(s *string) *string {
	if s != nil && len(*s) > 8000 {
		*s = strings.Clone((*s)[:8000])
	}
	return s
}

var noDeleteTime = time.Unix(0, 0)

func UserRow(u *sdkmodel.User) []interface{} {
	properties := u.PropertiesString()
	if !jsonFitsClickHouse(u.Properties) {
		raw, _ := json.Marshal(map[string]string{"payload": properties})
		properties = string(raw)
	}
	return []interface{}{
		u.ProjectID, u.UserID, u.Email, u.Name, u.FirstName, u.LastName, u.Phone, u.Avatar,
		properties, u.GroupID1, u.GroupID2, u.GroupID3, u.GroupID4, u.GroupID5, u.GroupID6,
		u.SdkEdition, u.SdkVersion, u.CurrentUrl, u.InitialRef, u.RefDomain,
		u.UtmSource, u.UtmMedium, u.UtmCampaign, u.Country, u.State, u.City, u.OrApiEndpoint,
		u.CreatedAt, u.FirstEventAt, u.LastSeen, noDeleteTime, uint8(0),
	}
}

func (c *connectorImpl) InsertUser(u *sdkmodel.User) error {
	if err := c.appendTo("pa_users", UserRow(u)...); err != nil {
		c.checkError("pa_users", err)
		return fmt.Errorf("can't append to pa_users batch: %s", err)
	}
	return nil
}

func UserTombstoneRow(projectID uint16, userID string) []interface{} {
	now := time.Now()
	return []interface{}{
		projectID, userID, "", "", "", "", "", "",
		"{}", []string{}, []string{}, []string{}, []string{}, []string{}, []string{},
		"", "", "", "", "", "", "", "", "", "", "", "",
		now, now, now, now, uint8(1),
	}
}

func (c *connectorImpl) InsertUserTombstone(projectID uint16, userID string) error {
	if err := c.appendTo("pa_users", UserTombstoneRow(projectID, userID)...); err != nil {
		c.checkError("pa_users", err)
		return fmt.Errorf("can't append to pa_users batch: %s", err)
	}
	return nil
}

func (c *connectorImpl) InsertUserDistinctID(projectID uint16, distinctID, userID string) error {
	if err := c.appendTo("pa_users_distinct_id", projectID, distinctID, userID); err != nil {
		c.checkError("pa_users_distinct_id", err)
		return fmt.Errorf("can't append to pa_users_distinct_id batch: %s", err)
	}
	return nil
}
