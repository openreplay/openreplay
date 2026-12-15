package api

import (
	config "openreplay/backend/internal/config/api"
	"openreplay/backend/pkg/analytics/model"
	"openreplay/backend/pkg/analytics/saved_searches"
	"openreplay/backend/pkg/analytics/search"
	"openreplay/backend/pkg/audits"
	auditsapi "openreplay/backend/pkg/audits/api"
	"openreplay/backend/pkg/db/postgres/pool"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/objectstorage"
	"openreplay/backend/pkg/server/api"
)

type auditSegments struct {
	savedSearches saved_searches.SavedSearches
}

func (s auditSegments) Get(projectID int, userID uint64, searchID string) (*model.SavedSearch, error) {
	return s.savedSearches.Get(projectID, userID, searchID, false)
}

func buildAuditsHandlers(log logger.Logger, cfg *config.Config, responser api.Responser, pgconn pool.Pool,
	searchService search.Search, savedSearches saved_searches.SavedSearches, objStore objectstorage.ObjectStorage) (api.Handlers, error) {
	if pgconn == nil || !cfg.AuditsEnabled {
		return nil, nil
	}
	store := audits.New(log, pgconn)
	estimator := audits.NewEstimator(log, searchService, auditSegments{savedSearches}).WithMembers(audits.NewMembers(pgconn))
	if cfg.AuditsAI {
		estimator = estimator.WithAI(audits.NewProjectAI(pgconn))
	} else {
		estimator = estimator.WithoutAI()
	}
	runner, err := audits.NewRunner(cfg.AuditsRunner, log, store, audits.ECSConfig{
		Cluster:          cfg.AuditsECSCluster,
		TaskDefinition:   cfg.AuditsECSTaskDefinition,
		Subnets:          audits.SplitList(cfg.AuditsECSSubnets),
		SecurityGroups:   audits.SplitList(cfg.AuditsECSSecurityGroups),
		CapacityProvider: cfg.AuditsECSCapacityProvider,
		Region:           cfg.AuditsECSRegion,
	})
	if err != nil {
		return nil, err
	}
	var presigner audits.Presigner
	if objStore != nil {
		presigner = objStore
	}
	return auditsapi.NewHandlers(log, cfg, responser, store, estimator, runner, presigner, cfg.AuditsBucket)
}
