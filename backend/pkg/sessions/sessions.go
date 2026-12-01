package sessions

import (
	"context"
	"fmt"
	"time"

	"openreplay/backend/pkg/cache"
	"openreplay/backend/pkg/db/postgres"
	"openreplay/backend/pkg/db/postgres/pool"
	"openreplay/backend/pkg/db/redis"
	"openreplay/backend/pkg/env"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/metrics/database"
	"openreplay/backend/pkg/projects"
	"openreplay/backend/pkg/url"
)

type Sessions interface {
	Add(session *Session) error
	AddCached(sessionID uint64, data map[string]string) error
	Get(sessionID uint64) (*Session, error)
	GetWithUpdatedIssueTypes(sessionID uint64, issueTypes []string) (*Session, error)
	GetCached(sessionID uint64) (map[string]string, error)
	GetDuration(sessionID uint64) (uint64, error)
	GetManySessions(sessionIDs []uint64) (map[uint64]*Session, error)
	UpdateDuration(sessionID uint64, timestamp uint64) (uint64, error)
	UpdateDurations(updates map[uint64]uint64) (map[uint64]uint64, error)
	UpdateEncryptionKey(sessionID uint64, key []byte) error
	UpdateUserID(sessionID uint64, userID string) error
	UpdateAnonymousID(sessionID uint64, userAnonymousID string) error
	UpdateReferrer(sessionID uint64, referrer string) error
	UpdateUTM(sessionID uint64, url string) error
	UpdateMetadata(sessionID uint64, key, value string) error
	UpdateEventsStats(sessionID uint64, events, pages int) error
	IsExist(projectID int, sessionID uint64) bool
	Commit()
	IsExists(sessionID uint64) (bool, error)
}

const (
	IgnoreInactiveProjects      = true
	DoNotIgnoreInactiveProjects = false
)

type sessionsImpl struct {
	log                    logger.Logger
	cache                  Cache
	missing                cache.Cache
	storage                Storage
	updates                Updates
	projects               projects.Projects
	ignoreInactiveProjects bool
}

func New(log logger.Logger, db pool.Pool, proj projects.Projects, redis *redis.Client, metrics database.Database, ignoreInactiveProjects bool) Sessions {
	return &sessionsImpl{
		log:                    log,
		cache:                  NewInMemoryCache(log, NewCache(redis, metrics), env.Uint64Default("SESSIONS_CACHE_MAX_SIZE", 256)<<20),
		missing:                cache.New(time.Second*10, time.Minute),
		storage:                NewStorage(db),
		updates:                NewSessionUpdates(log, db, metrics),
		projects:               proj,
		ignoreInactiveProjects: ignoreInactiveProjects,
	}
}

func (s *sessionsImpl) IsExists(sessionID uint64) (bool, error) {
	return false, nil
}

// Add usage: /start endpoint in http service
func (s *sessionsImpl) Add(session *Session) error {
	ctx := context.WithValue(context.Background(), "sessionID", session.SessionID)
	if cachedSession, err := s.cache.Get(session.SessionID); err == nil {
		s.log.Info(ctx, "[!] Session already exists in cache, new: %+v, cached: %+v", session, cachedSession)
	}
	err := s.storage.Add(session)
	if err != nil {
		return err
	}
	s.missing.Delete(session.SessionID)
	proj, err := s.projects.GetProject(session.ProjectID)
	if err != nil {
		return err
	}
	session.SaveRequestPayload = proj.SaveRequestPayloads
	if err := s.cache.Set(session); err != nil {
		s.log.Warn(ctx, "failed to cache session: %s", err)
	}
	return nil
}

func (s *sessionsImpl) getFromDB(sessionID uint64) (*Session, error) {
	session, err := s.storage.Get(sessionID)
	if err != nil {
		return nil, fmt.Errorf("failed to get session from postgres: %w", err)
	}
	getProject := s.projects.GetProject
	if s.ignoreInactiveProjects {
		getProject = s.projects.GetProjectNotDeleted
	}
	proj, err := getProject(session.ProjectID)
	if err != nil {
		return nil, fmt.Errorf("failed to get active project: %d, err: %w", session.ProjectID, err)
	}
	session.SaveRequestPayload = proj.SaveRequestPayloads
	return session, nil
}

func (s *sessionsImpl) missingErr(sessionID uint64) error {
	if err, ok := s.missing.Get(sessionID); ok {
		return err.(error)
	}
	return nil
}

func (s *sessionsImpl) setMissing(sessionID uint64, err error) {
	if postgres.IsNoRowsErr(err) {
		s.missing.Set(sessionID, err)
	}
}

// Get usage: db message processor + connectors in feature
func (s *sessionsImpl) Get(sessionID uint64) (*Session, error) {
	if err := s.missingErr(sessionID); err != nil {
		return nil, err
	}
	if sess, err := s.cache.Get(sessionID); err == nil {
		return sess, nil
	}

	// Get from postgres and update in-memory and redis caches
	session, err := s.getFromDB(sessionID)
	if err != nil {
		s.setMissing(sessionID, err)
		return nil, err
	}
	s.cache.Set(session)
	return session, nil
}

// GetWithUpdatedIssueTypes is a special method for a sessionEnd event handler
func (s *sessionsImpl) GetWithUpdatedIssueTypes(sessionID uint64, issueTypes []string) (*Session, error) {
	if err := s.missingErr(sessionID); err != nil {
		return nil, err
	}
	if err := s.storage.InsertIssueTypes(sessionID, issueTypes); err != nil {
		s.log.Warn(context.Background(), "failed to insert issue types: %s", err)
	}
	session, err := s.getFromDB(sessionID)
	if err != nil {
		s.setMissing(sessionID, err)
		return nil, err
	}
	if err := s.cache.Set(session); err != nil {
		ctx := context.WithValue(context.Background(), "sessionID", sessionID)
		s.log.Warn(ctx, "failed to cache session: %s", err)
	}
	return session, nil
}

func (s *sessionsImpl) AddCached(sessionID uint64, data map[string]string) error {
	return s.cache.SetCache(sessionID, data)
}

func (s *sessionsImpl) GetCached(sessionID uint64) (map[string]string, error) {
	return s.cache.GetCache(sessionID)
}

// GetDuration usage: in ender to check current and new duration to avoid duplicates
func (s *sessionsImpl) GetDuration(sessionID uint64) (uint64, error) {
	if err := s.missingErr(sessionID); err != nil {
		return 0, err
	}
	if sess, err := s.cache.Get(sessionID); err == nil {
		if sess.Duration != nil {
			return *sess.Duration, nil
		}
		return 0, nil
	}
	session, err := s.getFromDB(sessionID)
	if err != nil {
		s.setMissing(sessionID, err)
		return 0, err
	}
	if err := s.cache.Set(session); err != nil {
		ctx := context.WithValue(context.Background(), "sessionID", sessionID)
		s.log.Warn(ctx, "failed to cache session: %s", err)
	}
	if session.Duration != nil {
		return *session.Duration, nil
	}
	return 0, nil
}

// GetManySessions returns partial sessions: only SessionID, Platform, Duration, ProjectID and Timestamp are set.
func (s *sessionsImpl) GetManySessions(sessionIDs []uint64) (map[uint64]*Session, error) {
	res := make(map[uint64]*Session, len(sessionIDs))
	if len(sessionIDs) == 0 {
		return res, nil
	}
	sessionFromDB, err := s.storage.GetMany(sessionIDs)
	if err != nil {
		return nil, err
	}
	for _, sess := range sessionFromDB {
		res[sess.SessionID] = sess
	}
	return res, nil
}

// UpdateDuration usage: in ender to update session duration
func (s *sessionsImpl) UpdateDuration(sessionID uint64, timestamp uint64) (uint64, error) {
	newDuration, err := s.storage.UpdateDuration(sessionID, timestamp)
	if err != nil {
		return 0, err
	}
	s.cache.Delete(sessionID)
	return newDuration, nil
}

func (s *sessionsImpl) UpdateDurations(updates map[uint64]uint64) (map[uint64]uint64, error) {
	if len(updates) == 0 {
		return map[uint64]uint64{}, nil
	}
	newDurations, err := s.storage.UpdateDurations(updates)
	if err != nil {
		return nil, err
	}
	for sessionID := range newDurations {
		s.cache.Delete(sessionID)
	}
	return newDurations, nil
}

// UpdateEncryptionKey usage: in ender to update session encryption key if encryption is enabled
func (s *sessionsImpl) UpdateEncryptionKey(sessionID uint64, key []byte) error {
	return s.storage.InsertEncryptionKey(sessionID, key)
}

// UpdateUserID usage: in db handler
func (s *sessionsImpl) UpdateUserID(sessionID uint64, userID string) error {
	//s.updates.AddUserID(sessionID, userID) // TODO: maybe there is better solution with global cache
	if err := s.storage.InsertUserID(sessionID, userID); err != nil {
		return err
	}
	session, err := s.getFromDB(sessionID)
	if err != nil {
		return err
	}
	s.cache.Set(session)
	return nil
}

// UpdateAnonymousID usage: in db handler
func (s *sessionsImpl) UpdateAnonymousID(sessionID uint64, userAnonymousID string) error {
	s.updates.AddUserID(sessionID, userAnonymousID)
	return nil
}

// UpdateReferrer usage: in db handler on each page event
func (s *sessionsImpl) UpdateReferrer(sessionID uint64, referrer string) error {
	if referrer == "" {
		return nil
	}
	baseReferrer := url.DiscardURLQuery(referrer)
	s.updates.SetReferrer(sessionID, referrer, baseReferrer)
	return nil
}

func (s *sessionsImpl) UpdateUTM(sessionID uint64, pageUrl string) error {
	params, err := url.GetURLQueryParams(pageUrl)
	if err != nil {
		return err
	}
	utmSource := params["utm_source"]
	utmMedium := params["utm_medium"]
	utmCampaign := params["utm_campaign"]
	if utmSource == "" && utmMedium == "" && utmCampaign == "" {
		return nil
	}
	s.updates.SetUTM(sessionID, utmSource, utmMedium, utmCampaign)
	return nil
}

// UpdateMetadata usage: in db handler on each metadata event
func (s *sessionsImpl) UpdateMetadata(sessionID uint64, key, value string) error {
	session, err := s.Get(sessionID)
	if err != nil {
		return err
	}
	project, err := s.projects.GetProject(session.ProjectID)
	if err != nil {
		return err
	}

	keyNo := project.GetMetadataNo(key)
	if keyNo == 0 {
		return nil
	}

	s.updates.SetMetadata(sessionID, keyNo, value)
	return nil
}

func (s *sessionsImpl) UpdateEventsStats(sessionID uint64, events, pages int) error {
	s.updates.AddEvents(sessionID, events, pages)
	return nil
}

func (s *sessionsImpl) IsExist(projectID int, sessionID uint64) bool {
	exists, err := s.storage.IsExist(projectID, sessionID)
	if err != nil {
		return false
	}
	return exists
}

func (s *sessionsImpl) Commit() {
	s.updates.Commit()
}
