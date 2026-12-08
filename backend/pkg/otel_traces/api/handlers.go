package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"

	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/otel_traces"
	"openreplay/backend/pkg/server/api"
)

type handlersImpl struct {
	log      logger.Logger
	traces   otel_traces.Traces
	handlers []*api.Description
}

func NewHandlers(log logger.Logger, req api.RequestHandler, traces otel_traces.Traces) (api.Handlers, error) {
	h := &handlersImpl{log: log, traces: traces}
	h.handlers = []*api.Description{
		{Path: "/{project}/traces/search", Method: "POST", Handler: req.HandleWithBody(h.search), Permissions: api.NoPermissions, AuditTrail: api.DoNotTrack},
		{Path: "/{project}/traces/histogram", Method: "POST", Handler: req.HandleWithBody(h.histogram), Permissions: api.NoPermissions, AuditTrail: api.DoNotTrack},
		{Path: "/{project}/traces/facets", Method: "POST", Handler: req.HandleWithBody(h.facets), Permissions: api.NoPermissions, AuditTrail: api.DoNotTrack},
		{Path: "/{project}/traces/facets", Method: "GET", Handler: req.Handle(h.facetsList), Permissions: api.NoPermissions, AuditTrail: api.DoNotTrack},
		{Path: "/{project}/traces/autocomplete", Method: "GET", Handler: req.Handle(h.autocomplete), Permissions: api.NoPermissions, AuditTrail: api.DoNotTrack},
		{Path: "/{project}/traces/{traceId:[0-9a-f]{32}}", Method: "GET", Handler: req.Handle(h.get), Permissions: api.NoPermissions, AuditTrail: api.DoNotTrack},
	}
	return h, nil
}

func (h *handlersImpl) GetAll() []*api.Description {
	return h.handlers
}

func (h *handlersImpl) search(ctx *api.RequestContext) (any, int, error) {
	req := &otel_traces.SearchRequest{}
	projectID, code, err := parse(ctx, req)
	if err != nil {
		return nil, code, err
	}
	resp, err := h.traces.Search(ctx.Request.Context(), projectID, req)
	return h.respond(ctx, resp, err)
}

func (h *handlersImpl) histogram(ctx *api.RequestContext) (any, int, error) {
	req := &otel_traces.HistogramRequest{}
	projectID, code, err := parse(ctx, req)
	if err != nil {
		return nil, code, err
	}
	resp, err := h.traces.Histogram(ctx.Request.Context(), projectID, req)
	return h.respond(ctx, resp, err)
}

func (h *handlersImpl) facets(ctx *api.RequestContext) (any, int, error) {
	req := &otel_traces.FacetsRequest{}
	projectID, code, err := parse(ctx, req)
	if err != nil {
		return nil, code, err
	}
	resp, err := h.traces.Facets(ctx.Request.Context(), projectID, req)
	return h.respond(ctx, resp, err)
}

func (h *handlersImpl) facetsList(ctx *api.RequestContext) (any, int, error) {
	projectID, err := ctx.GetProjectID()
	if err != nil {
		return nil, http.StatusBadRequest, err
	}
	resp, err := h.traces.FacetsList(ctx.Request.Context(), projectID)
	return h.respond(ctx, resp, err)
}

func (h *handlersImpl) autocomplete(ctx *api.RequestContext) (any, int, error) {
	projectID, err := ctx.GetProjectID()
	if err != nil {
		return nil, http.StatusBadRequest, err
	}
	qv := ctx.Request.URL.Query()
	userID := api.GetUser(ctx.Request).ID
	resp, err := h.traces.Autocomplete(ctx.Request.Context(), projectID, userID, qv.Get("propertyName"), qv.Get("source"), qv.Get("q"))
	return h.respond(ctx, resp, err)
}

func (h *handlersImpl) get(ctx *api.RequestContext) (any, int, error) {
	projectID, err := ctx.GetProjectID()
	if err != nil {
		return nil, http.StatusBadRequest, err
	}
	traceID, err := api.GetParam(ctx.Request, "traceId")
	if err != nil {
		return nil, http.StatusBadRequest, err
	}
	resp, err := h.traces.Get(ctx.Request.Context(), projectID, traceID)
	return h.respond(ctx, resp, err)
}

func parse(ctx *api.RequestContext, req any) (uint32, int, error) {
	projectID, err := ctx.GetProjectID()
	if err != nil {
		return 0, http.StatusBadRequest, err
	}
	if err := json.Unmarshal(ctx.Body, req); err != nil {
		return 0, http.StatusBadRequest, fmt.Errorf("invalid request body: %w", err)
	}
	return projectID, 0, nil
}

func (h *handlersImpl) respond(ctx *api.RequestContext, resp any, err error) (any, int, error) {
	switch {
	case err == nil:
		return resp, http.StatusOK, nil
	case otel_traces.IsValidationError(err):
		return nil, http.StatusBadRequest, err
	case errors.Is(err, otel_traces.ErrNotFound):
		return nil, http.StatusNotFound, err
	case errors.Is(err, otel_traces.ErrTimeout):
		return nil, http.StatusRequestTimeout, err
	default:
		h.log.Error(ctx.Request.Context(), "otel traces query failed: %s", err)
		return nil, http.StatusInternalServerError, errors.New("failed to query traces")
	}
}
