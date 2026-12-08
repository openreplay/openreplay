package api

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/go-playground/validator/v10"

	config "openreplay/backend/internal/config/api"
	"openreplay/backend/pkg/accounts"
	"openreplay/backend/pkg/alerts"
	"openreplay/backend/pkg/analytics/cards"
	"openreplay/backend/pkg/analytics/charts"
	"openreplay/backend/pkg/analytics/dashboards"
	analyticsEvents "openreplay/backend/pkg/analytics/events"
	analyticsEventsAPI "openreplay/backend/pkg/analytics/events/api"
	filtersCatalog "openreplay/backend/pkg/analytics/filters_catalog"
	filtersCatalogAPI "openreplay/backend/pkg/analytics/filters_catalog/api"
	"openreplay/backend/pkg/analytics/lexicon"
	lexiconAPI "openreplay/backend/pkg/analytics/lexicon/api"
	"openreplay/backend/pkg/analytics/model"
	"openreplay/backend/pkg/analytics/saved_searches"
	"openreplay/backend/pkg/analytics/search"
	"openreplay/backend/pkg/analytics/users"
	usersAPI "openreplay/backend/pkg/analytics/users/api"
	"openreplay/backend/pkg/api_key"
	"openreplay/backend/pkg/assist"
	"openreplay/backend/pkg/canvas"
	"openreplay/backend/pkg/conditions"
	conditionsApi "openreplay/backend/pkg/conditions/projects_api"
	chdb "openreplay/backend/pkg/db/clickhouse"
	"openreplay/backend/pkg/db/postgres/pool"
	"openreplay/backend/pkg/db/redis"
	"openreplay/backend/pkg/events"
	eventAPI "openreplay/backend/pkg/events/api"
	"openreplay/backend/pkg/favorite"
	favoriteAPI "openreplay/backend/pkg/favorite/api"
	"openreplay/backend/pkg/ingest_keys"
	ingestKeysAPI "openreplay/backend/pkg/ingest_keys/api"
	integrationsAPI "openreplay/backend/pkg/integrations/api"
	integrationsService "openreplay/backend/pkg/integrations/service"
	"openreplay/backend/pkg/jobs"
	"openreplay/backend/pkg/logger"
	assistMetrics "openreplay/backend/pkg/metrics/assist"
	"openreplay/backend/pkg/metrics/database"
	"openreplay/backend/pkg/metrics/web"
	"openreplay/backend/pkg/notes"
	noteAPI "openreplay/backend/pkg/notes/api"
	"openreplay/backend/pkg/notifications"
	"openreplay/backend/pkg/objectstorage"
	"openreplay/backend/pkg/otel_logs"
	otelLogsAPI "openreplay/backend/pkg/otel_logs/api"
	"openreplay/backend/pkg/otel_traces"
	otelTracesAPI "openreplay/backend/pkg/otel_traces/api"
	"openreplay/backend/pkg/projects"
	projectsAdmin "openreplay/backend/pkg/projects/admin"
	replayAPI "openreplay/backend/pkg/replays/api"
	"openreplay/backend/pkg/replays/service"
	"openreplay/backend/pkg/senders"
	"openreplay/backend/pkg/server/api"
	"openreplay/backend/pkg/session"
	sessionAPI "openreplay/backend/pkg/session/api"
	tagAdmin "openreplay/backend/pkg/tags/admin"
	"openreplay/backend/pkg/team"
	"openreplay/backend/pkg/views"
	"openreplay/backend/pkg/webhooks"
)

type serviceBuilder struct {
	sessionAPI         api.Handlers
	eventAPI           api.Handlers
	analyticsEventsAPI api.Handlers
	favoriteAPI        api.Handlers
	noteAPI            api.Handlers
	replayAPI          api.Handlers
	apiKeyAPI          api.Handlers
	conditionsAPI      api.Handlers
	cardsAPI           api.Handlers
	dashboardsAPI      api.Handlers
	chartsAPI          api.Handlers
	searchAPI          api.Handlers
	savedSearchesAPI   api.Handlers
	usersAPI           api.Handlers
	lexiconAPI         api.Handlers
	tagsAdminAPI       api.Handlers
	filtersCatalogAPI  api.Handlers
	integrationsAPI    api.Handlers
	alertsAPI          api.Handlers
	notificationsAPI   api.Handlers
	projectsAdminAPI   api.Handlers
	accountsAPI        api.Handlers
	webhooksAPI        api.Handlers
	teamAPI            api.Handlers
	ingestKeysAPI      api.Handlers
	otelLogsAPI        api.Handlers
	otelTracesAPI      api.Handlers
	logsViewsAPI       api.Handlers
	tracesViewsAPI     api.Handlers
	extraHandlers      []api.Handlers
	workers            []Worker
	wg                 sync.WaitGroup
}

func (b *serviceBuilder) Handlers() []api.Handlers {
	handlers := []api.Handlers{b.sessionAPI, b.eventAPI, b.filtersCatalogAPI, b.analyticsEventsAPI, b.favoriteAPI, b.noteAPI, b.replayAPI, b.apiKeyAPI, b.conditionsAPI,
		b.chartsAPI, b.dashboardsAPI, b.cardsAPI, b.searchAPI, b.savedSearchesAPI, b.usersAPI, b.lexiconAPI, b.tagsAdminAPI, b.integrationsAPI, b.alertsAPI, b.notificationsAPI, b.projectsAdminAPI, b.accountsAPI, b.webhooksAPI, b.teamAPI,
		b.ingestKeysAPI, b.otelLogsAPI, b.otelTracesAPI, b.logsViewsAPI, b.tracesViewsAPI}
	return append(handlers, b.extraHandlers...)
}

func (b *serviceBuilder) Run() {
	for _, w := range b.workers {
		b.wg.Add(1)
		go func(w Worker) {
			defer b.wg.Done()
			w.Run()
		}(w)
	}
}

func (b *serviceBuilder) Close() {
	for _, w := range b.workers {
		w.Stop()
	}
	b.wg.Wait()
}

func NewServiceBuilder(log logger.Logger, cfg *config.Config, webMetrics web.Web, assistMetric assistMetrics.Assist, dbMetrics database.Database, pgconn pool.Pool, redisClient *redis.Client, chconn clickhouse.Conn, chSessionFactory chdb.SessionFactory, objStore objectstorage.ObjectStorage, projects projects.Projects, canvases canvas.Canvases) (Service, error) {
	responser := api.NewResponser(webMetrics)

	reqValidator := validator.New()
	reqValidator.RegisterStructValidation(model.ValidateMetricFields, model.MetricPayload{})
	reqValidator.RegisterStructValidation(model.ValidateFilterFields, model.Filter{})
	reqValidator.RegisterStructValidation(cards.ValidateCardFields, cards.CardBase{})

	viewService, err := views.New(pgconn, chconn)
	if err != nil {
		return nil, fmt.Errorf("failed to create view service: %s", err)
	}

	assistService, err := assist.NewAssist(log, cfg, pgconn, redisClient, projects, assistMetric)
	if err != nil {
		return nil, fmt.Errorf("failed to create assist service: %s", err)
	}

	files, err := service.New(log, cfg, objStore, canvases)
	if err != nil {
		return nil, err
	}

	sessionService, err := session.NewService(log, pgconn, viewService, files,
		time.Duration(cfg.SessionExistsCacheTTL)*time.Second,
		time.Duration(cfg.SessionWindowCacheTTL)*time.Second)
	if err != nil {
		return nil, fmt.Errorf("can't init session service: %s", err)
	}
	sessionHandlers, err := sessionAPI.NewHandlers(log, cfg, responser, sessionService, assistService, files)
	if err != nil {
		return nil, err
	}

	eventService, err := events.New(log, chconn)
	if err != nil {
		return nil, err
	}
	eventHandlers, err := eventAPI.NewHandlers(log, &cfg.HTTP, responser, eventService, sessionService, projects)
	if err != nil {
		return nil, err
	}

	requestHandler := api.NewRequestHandler(log, responser, cfg.JsonSizeLimit)

	segmentsService := lexicon.NewSegments(log, pgconn)

	tagAdminService := tagAdmin.NewTagService(log, pgconn, chconn)
	tagAdminHandlers, err := tagAdmin.NewHandlers(log, requestHandler, tagAdminService)
	if err != nil {
		return nil, err
	}

	searchService, err := search.New(log, chconn, pgconn, segmentsService, time.Duration(cfg.MetadataCacheTTL)*time.Second)
	if err != nil {
		return nil, err
	}
	searchHandlers, err := search.NewHandlers(log, cfg, responser, searchService, reqValidator)
	if err != nil {
		return nil, err
	}

	savedSearchesService := saved_searches.New(log, pgconn, searchService)
	savedSearchesHandlers, err := saved_searches.NewHandlers(log, cfg, responser, savedSearchesService, reqValidator)
	if err != nil {
		return nil, err
	}

	logsViewsService := saved_searches.NewLogsViews(log, pgconn)
	logsViewsHandlers, err := saved_searches.NewLogsViewsHandlers(log, cfg, responser, logsViewsService, reqValidator)
	if err != nil {
		return nil, err
	}
	tracesViewsService := saved_searches.NewTracesViews(log, pgconn)
	tracesViewsHandlers, err := saved_searches.NewTracesViewsHandlers(log, cfg, responser, tracesViewsService, reqValidator)
	if err != nil {
		return nil, err
	}

	filtersCatalogService := filtersCatalog.New(log, chconn, projects, savedSearchesService, tagAdminService)
	filtersCatalogHandlers, err := filtersCatalogAPI.NewHandlers(log, requestHandler, filtersCatalogService, projects, assistService)
	if err != nil {
		return nil, err
	}

	lexiconService := lexicon.New(log, chconn, filtersCatalogService)

	analyticsEventsService, err := analyticsEvents.New(log, chconn, lexiconService)
	if err != nil {
		return nil, err
	}
	analyticsEventsHandlers, err := analyticsEventsAPI.NewHandlers(log, requestHandler, analyticsEventsService)
	if err != nil {
		return nil, err
	}

	usersService, err := users.New(log, chconn, redisClient)
	if err != nil {
		return nil, err
	}
	usersHandlers, err := usersAPI.NewHandlers(log, requestHandler, usersService)
	if err != nil {
		return nil, err
	}

	jobsService := jobs.New(log, pgconn)

	favService, err := favorite.New(log, pgconn, chconn, objStore)
	if err != nil {
		return nil, err
	}
	favHandlers, err := favoriteAPI.NewHandlers(log, responser, favService)
	if err != nil {
		return nil, err
	}

	noteService, err := notes.New(log, pgconn)
	if err != nil {
		return nil, err
	}
	noteHandlers, err := noteAPI.NewHandlers(log, &cfg.HTTP, responser, noteService)
	if err != nil {
		return nil, err
	}

	replayHandlers, err := replayAPI.NewHandlers(log, responser, sessionService, files)
	if err != nil {
		return nil, err
	}

	apiKeyHandlers, err := api_key.NewHandlers(log, requestHandler, projects, usersService, analyticsEventsService, jobsService, assistService, cfg)
	if err != nil {
		return nil, err
	}

	conditionsService := conditions.New(pgconn)
	conditionsHandlers, err := conditionsApi.NewHandlers(log, &cfg.HTTP, responser, conditionsService)
	if err != nil {
		return nil, err
	}

	cardsService := cards.New(log, pgconn)
	cardsHandlers, err := cards.NewHandlers(log, cfg, responser, cardsService, reqValidator, charts.ValidateBreakdowns)
	if err != nil {
		return nil, err
	}

	dashboardsService, err := dashboards.New(log, pgconn)
	if err != nil {
		return nil, err
	}
	dashboardsHandlers, err := dashboards.NewHandlers(log, cfg, responser, dashboardsService, reqValidator)
	if err != nil {
		return nil, err
	}

	chartsService, err := charts.New(log, chconn, chSessionFactory, segmentsService, tagAdminService)
	if err != nil {
		return nil, err
	}
	chartsHandlers, err := charts.NewHandlers(log, cfg, responser, chartsService, cardsService, reqValidator)
	if err != nil {
		return nil, err
	}

	lexiconHandlers, err := lexiconAPI.NewHandlers(log, requestHandler, lexiconService)
	if err != nil {
		return nil, err
	}

	integrator, err := integrationsService.NewService(log, pgconn, objStore)
	if err != nil {
		return nil, err
	}
	integrationsHandlers, err := integrationsAPI.NewHandlers(log, cfg.JsonSizeLimit, responser, requestHandler, integrator)
	if err != nil {
		return nil, err
	}

	alertsHandlers, err := alerts.NewHandlers(log, requestHandler, alerts.New(log, pgconn, chconn))
	if err != nil {
		return nil, err
	}

	notificationsHandlers, err := notifications.NewHandlers(log, requestHandler, notifications.New(log, pgconn))
	if err != nil {
		return nil, err
	}

	projectsAdminHandlers, err := projectsAdmin.NewHandlers(log, requestHandler, projectsAdmin.New(log, pgconn, projects))
	if err != nil {
		return nil, err
	}

	accountsHandlers, err := accounts.NewHandlers(log, cfg, requestHandler, accounts.New(log, cfg, pgconn))
	if err != nil {
		return nil, err
	}

	webhooksHandlers, err := webhooks.NewHandlers(log, requestHandler, webhooks.New(pgconn))
	if err != nil {
		return nil, err
	}

	var mailer team.Mailer
	if email, err := senders.NewEmail(cfg.SMTP); err != nil {
		log.Warn(context.Background(), "invitation emails disabled: %s", err)
	} else {
		mailer = email
	}
	teamHandlers, err := team.NewHandlers(log, requestHandler, team.New(log, cfg, pgconn, mailer))
	if err != nil {
		return nil, err
	}

	ingestKeysHandlers, err := ingestKeysAPI.NewHandlers(log, requestHandler, ingest_keys.New(log, pgconn, redisClient))
	if err != nil {
		return nil, err
	}

	otelLogsHandlers, err := otelLogsAPI.NewHandlers(log, requestHandler, otel_logs.New(log, chconn, logsViewsService))
	if err != nil {
		return nil, err
	}

	otelTracesHandlers, err := otelTracesAPI.NewHandlers(log, requestHandler, otel_traces.New(log, chconn, tracesViewsService))
	if err != nil {
		return nil, err
	}

	extraHandlers, workers, err := eeServices(eeDeps{
		log:        log,
		cfg:        cfg,
		pgconn:     pgconn,
		objStore:   objStore,
		projects:   projects,
		webMetrics: webMetrics,
		dbMetrics:  dbMetrics,
	})
	if err != nil {
		return nil, err
	}
	if w, ok := favService.(Worker); ok {
		workers = append(workers, w)
	}

	return &serviceBuilder{
		sessionAPI:         sessionHandlers,
		eventAPI:           eventHandlers,
		analyticsEventsAPI: analyticsEventsHandlers,
		favoriteAPI:        favHandlers,
		noteAPI:            noteHandlers,
		replayAPI:          replayHandlers,
		apiKeyAPI:          apiKeyHandlers,
		conditionsAPI:      conditionsHandlers,
		cardsAPI:           cardsHandlers,
		dashboardsAPI:      dashboardsHandlers,
		chartsAPI:          chartsHandlers,
		searchAPI:          searchHandlers,
		savedSearchesAPI:   savedSearchesHandlers,
		usersAPI:           usersHandlers,
		lexiconAPI:         lexiconHandlers,
		tagsAdminAPI:       tagAdminHandlers,
		filtersCatalogAPI:  filtersCatalogHandlers,
		integrationsAPI:    integrationsHandlers,
		alertsAPI:          alertsHandlers,
		notificationsAPI:   notificationsHandlers,
		projectsAdminAPI:   projectsAdminHandlers,
		accountsAPI:        accountsHandlers,
		webhooksAPI:        webhooksHandlers,
		teamAPI:            teamHandlers,
		ingestKeysAPI:      ingestKeysHandlers,
		otelLogsAPI:        otelLogsHandlers,
		otelTracesAPI:      otelTracesHandlers,
		logsViewsAPI:       logsViewsHandlers,
		tracesViewsAPI:     tracesViewsHandlers,
		extraHandlers:      extraHandlers,
		workers:            workers,
	}, nil
}
