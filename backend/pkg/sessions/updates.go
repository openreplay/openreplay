package sessions

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"openreplay/backend/pkg/db/postgres/pool"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/metrics/database"
)

type Updates interface {
	AddUserID(sessionID uint64, userID string)
	AddAnonID(sessionID uint64, userID string)
	SetReferrer(sessionID uint64, referrer, baseReferrer string)
	SetMetadata(sessionID uint64, keyNo uint, value string)
	SetUTM(sessionID uint64, utmSource, utmMedium, utmCampaign string)
	AddEvents(sessionID uint64, events, pages int)
	Commit()
}

type updatesImpl struct {
	log     logger.Logger
	db      pool.Pool
	mu      sync.Mutex
	updates map[uint64]*sessionUpdate
	metrics database.Database
}

func NewSessionUpdates(log logger.Logger, db pool.Pool, metrics database.Database) Updates {
	return &updatesImpl{
		log:     log,
		db:      db,
		updates: make(map[uint64]*sessionUpdate),
		metrics: metrics,
	}
}

func (u *updatesImpl) update(sessionID uint64, fn func(*sessionUpdate)) {
	u.mu.Lock()
	su := u.updates[sessionID]
	if su == nil {
		su = NewSessionUpdate(sessionID)
		u.updates[sessionID] = su
	}
	fn(su)
	u.mu.Unlock()
}

func (u *updatesImpl) AddUserID(sessionID uint64, userID string) {
	u.update(sessionID, func(su *sessionUpdate) { su.setUserID(userID) })
}

func (u *updatesImpl) AddAnonID(sessionID uint64, userID string) {
	u.update(sessionID, func(su *sessionUpdate) { su.setAnonID(userID) })
}

func (u *updatesImpl) SetReferrer(sessionID uint64, referrer, baseReferrer string) {
	u.update(sessionID, func(su *sessionUpdate) { su.setReferrer(referrer, baseReferrer) })
}

func (u *updatesImpl) SetMetadata(sessionID uint64, keyNo uint, value string) {
	u.update(sessionID, func(su *sessionUpdate) { su.setMetadata(keyNo, value) })
}

func (u *updatesImpl) SetUTM(sessionID uint64, utmSource, utmMedium, utmCampaign string) {
	u.update(sessionID, func(su *sessionUpdate) { su.setUTM(utmSource, utmMedium, utmCampaign) })
}

func (u *updatesImpl) AddEvents(sessionID uint64, events, pages int) {
	u.update(sessionID, func(su *sessionUpdate) { su.addEvents(events, pages) })
}

func (u *updatesImpl) Commit() {
	u.mu.Lock()
	if len(u.updates) == 0 {
		u.mu.Unlock()
		return
	}
	batch := u.updates
	u.updates = make(map[uint64]*sessionUpdate)
	u.mu.Unlock()

	b := &pgx.Batch{}
	for _, upd := range batch {
		if str, args := upd.request(); str != "" {
			b.Queue(str, args...)
		}
	}
	// Record batch size
	u.metrics.RecordBatchElements(float64(b.Len()))

	start := time.Now()

	// Send batch to db and execute
	br := u.db.SendBatch(b)
	l := b.Len()
	failed := false
	for i := 0; i < l; i++ {
		if _, err := br.Exec(); err != nil {
			u.log.Error(context.Background(), "error in PG batch.Exec(): %s", err)
			failed = true
			break
		}
	}
	if err := br.Close(); err != nil {
		u.log.Error(context.Background(), "error in PG batch.Close(): %s", err)
	}
	if failed {
		for _, upd := range batch {
			if str, args := upd.request(); str != "" {
				if err := u.db.Exec(str, args...); err != nil {
					u.log.Error(context.Background(), "error in PG Exec(): %s", err)
				}
			}
		}
	}
	u.metrics.RecordBatchInsertDuration(float64(time.Now().Sub(start).Milliseconds()))
}

type sessionUpdate struct {
	sessionID    uint64
	userID       *string
	anonID       *string
	referrer     *string
	baseReferrer *string
	metadata     map[uint]string
	pages        int
	events       int
	errors       int
	utmSource    *string
	utmMedium    *string
	utmCampaign  *string
}

func NewSessionUpdate(sessionID uint64) *sessionUpdate {
	return &sessionUpdate{
		sessionID: sessionID,
		pages:     0,
		events:    0,
		errors:    0,
		metadata:  make(map[uint]string),
	}
}

const maxTextLength = 8000

func cropText(text string) string {
	if len(text) > maxTextLength {
		count := 0
		for i := range text {
			if count == maxTextLength {
				text = text[:i]
				break
			}
			count++
		}
	}
	return strings.Clone(text)
}

func cropTextPtr(text string) *string {
	text = cropText(text)
	return &text
}

func (su *sessionUpdate) setUserID(userID string) {
	su.userID = cropTextPtr(userID)
}

func (su *sessionUpdate) setAnonID(anonID string) {
	su.anonID = cropTextPtr(anonID)
}

func (su *sessionUpdate) setReferrer(referrer, baseReferrer string) {
	su.referrer = cropTextPtr(referrer)
	su.baseReferrer = cropTextPtr(baseReferrer)
}

func (su *sessionUpdate) setMetadata(keyNo uint, value string) {
	su.metadata[keyNo] = cropText(value)
}

func (su *sessionUpdate) setUTM(utmSource, utmMedium, utmCampaign string) {
	if utmSource != "" {
		su.utmSource = cropTextPtr(utmSource)
	}
	if utmMedium != "" {
		su.utmMedium = cropTextPtr(utmMedium)
	}
	if utmCampaign != "" {
		su.utmCampaign = cropTextPtr(utmCampaign)
	}
}

func (su *sessionUpdate) addEvents(events, pages int) {
	su.events += events
	su.pages += pages
}

func (su *sessionUpdate) addErrors(errors int) {
	su.errors += errors
}

func (su *sessionUpdate) request() (string, []interface{}) {
	sqlReq := "UPDATE sessions SET"
	sqlArgs := make([]interface{}, 0)
	varsCounter := 0

	if su.userID != nil {
		varsCounter++
		sqlReq += fmt.Sprintf(" user_id = LEFT($%d, 8000),", varsCounter)
		sqlArgs = append(sqlArgs, *su.userID)
	}
	if su.anonID != nil {
		varsCounter++
		sqlReq += fmt.Sprintf(" user_anonymous_id = LEFT($%d, 8000),", varsCounter)
		sqlArgs = append(sqlArgs, *su.anonID)
	}
	if su.referrer != nil {
		varsCounter += 2
		sqlReq += fmt.Sprintf(" referrer = LEFT($%d, 8000), base_referrer = LEFT($%d, 8000),", varsCounter-1, varsCounter)
		sqlArgs = append(sqlArgs, *su.referrer, *su.baseReferrer)
	}
	for keyNo, value := range su.metadata {
		varsCounter++
		sqlReq += fmt.Sprintf(" metadata_%d = LEFT($%d, 8000),", keyNo, varsCounter)
		sqlArgs = append(sqlArgs, value)
	}
	if su.pages > 0 {
		varsCounter++
		sqlReq += fmt.Sprintf(" pages_count = pages_count + $%d,", varsCounter)
		sqlArgs = append(sqlArgs, su.pages)
	}
	if su.events > 0 {
		varsCounter++
		sqlReq += fmt.Sprintf(" events_count = events_count + $%d,", varsCounter)
		sqlArgs = append(sqlArgs, su.events)
	}
	if su.errors > 0 {
		varsCounter++
		sqlReq += fmt.Sprintf(" errors_count = errors_count + $%d,", varsCounter)
		sqlArgs = append(sqlArgs, su.errors)
	}

	if su.utmSource != nil {
		varsCounter++
		sqlReq += fmt.Sprintf(" utm_source = LEFT($%d, 8000),", varsCounter)
		sqlArgs = append(sqlArgs, *su.utmSource)
	}
	if su.utmMedium != nil {
		varsCounter++
		sqlReq += fmt.Sprintf(" utm_medium = LEFT($%d, 8000),", varsCounter)
		sqlArgs = append(sqlArgs, *su.utmMedium)
	}
	if su.utmCampaign != nil {
		varsCounter++
		sqlReq += fmt.Sprintf(" utm_campaign = LEFT($%d, 8000),", varsCounter)
		sqlArgs = append(sqlArgs, *su.utmCampaign)
	}

	if varsCounter == 0 {
		return "", nil
	}
	varsCounter++
	sqlReq = sqlReq[:len(sqlReq)-1] + fmt.Sprintf(" WHERE session_id = $%d", varsCounter)
	sqlArgs = append(sqlArgs, su.sessionID)

	return sqlReq, sqlArgs
}
