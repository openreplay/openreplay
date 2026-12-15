package api

import (
	config "openreplay/backend/internal/config/api"
	"openreplay/backend/pkg/analytics/saved_searches"
	"openreplay/backend/pkg/analytics/search"
	"openreplay/backend/pkg/db/postgres/pool"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/objectstorage"
	"openreplay/backend/pkg/server/api"
)

func buildAuditsHandlers(log logger.Logger, cfg *config.Config, responser api.Responser, pgconn pool.Pool,
	searchService search.Search, savedSearches saved_searches.SavedSearches, objStore objectstorage.ObjectStorage) (api.Handlers, error) {
	return nil, nil
}
