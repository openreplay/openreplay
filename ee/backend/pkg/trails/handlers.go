package trails

import (
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/projects"
	"openreplay/backend/pkg/server/api"
)

var (
	errRoleRequired = errors.New("You need a different role to access this resource")
	errInternal     = errors.New("internal server error")
	errInvalidBody  = errors.New("invalid request body")
	errNoProject    = errors.New("project not found")
)

type handlersImpl struct {
	log      logger.Logger
	service  Trails
	projects projects.Projects
	handlers []*api.Description
}

func NewHandlers(log logger.Logger, req api.RequestHandler, service Trails, projects projects.Projects) (api.Handlers, error) {
	h := &handlersImpl{
		log:      log,
		service:  service,
		projects: projects,
	}
	h.handlers = []*api.Description{
		{"/trails", "POST", req.HandleWithBody(h.searchTrails), api.NoPermissions, "get_trails"},
		{"/trails/actions", "POST", req.Handle(h.listActions), api.NoPermissions, "get_available_trail_actions"},
		{"/public/trails", "GET", req.Handle(h.publicSearchTrails), []string{api.PublicKeyPermission}, "api_get_trails"},
		{"/public/{project}/trails", "GET", req.Handle(h.publicSearchProjectTrails), []string{api.PublicKeyPermission}, "api_get_project_trails"},
	}
	return h, nil
}

func (h *handlersImpl) GetAll() []*api.Description {
	return h.handlers
}

func (h *handlersImpl) searchTrails(r *api.RequestContext) (any, int, error) {
	u := api.GetUser(r.Request)
	if !u.IsAdmin() {
		return nil, http.StatusUnauthorized, errRoleRequired
	}
	req := &SearchRequest{}
	if len(r.Body) > 0 {
		if err := json.Unmarshal(r.Body, req); err != nil {
			return nil, http.StatusBadRequest, errInvalidBody
		}
	}
	p, err := req.params(time.Now())
	if err != nil {
		return nil, http.StatusBadRequest, err
	}
	res, err := h.service.Search(r.Request.Context(), u.TenantID, p)
	if err != nil {
		h.log.Error(r.Request.Context(), "failed to search trails: %s", err)
		return nil, http.StatusInternalServerError, errInternal
	}
	return res, 0, nil
}

func (h *handlersImpl) listActions(r *api.RequestContext) (any, int, error) {
	u := api.GetUser(r.Request)
	if !u.IsAdmin() {
		return nil, http.StatusUnauthorized, errRoleRequired
	}
	actions, err := h.service.Actions(r.Request.Context(), u.TenantID)
	if err != nil {
		h.log.Error(r.Request.Context(), "failed to list trail actions: %s", err)
		return nil, http.StatusInternalServerError, errInternal
	}
	return actions, 0, nil
}

func (h *handlersImpl) publicSearchTrails(r *api.RequestContext) (any, int, error) {
	tenantID, err := api.GetTenantID(r.Request)
	if err != nil {
		return nil, http.StatusUnauthorized, err
	}
	return h.publicSearch(r, tenantID, nil)
}

func (h *handlersImpl) publicSearchProjectTrails(r *api.RequestContext) (any, int, error) {
	tenantID, err := api.GetTenantID(r.Request)
	if err != nil {
		return nil, http.StatusUnauthorized, err
	}
	projectKey, err := api.GetParam(r.Request, "project")
	if err != nil {
		return nil, http.StatusBadRequest, err
	}
	project, err := h.projects.GetProjectByKeyAndTenant(projectKey, tenantID)
	if err != nil {
		return nil, http.StatusNotFound, errNoProject
	}
	return h.publicSearch(r, tenantID, &project.ProjectID)
}

func (h *handlersImpl) publicSearch(r *api.RequestContext, tenantID int, projectID *uint32) (any, int, error) {
	req, err := publicSearchRequest(r.Request.URL.Query())
	if err != nil {
		return nil, http.StatusBadRequest, err
	}
	p, err := req.params(time.Now())
	if err != nil {
		return nil, http.StatusBadRequest, err
	}
	p.projectID = projectID
	res, err := h.service.Search(r.Request.Context(), uint64(tenantID), p)
	if err != nil {
		h.log.Error(r.Request.Context(), "failed to search trails: %s", err)
		return nil, http.StatusInternalServerError, errInternal
	}
	return newPublicSearchResponse(res), 0, nil
}
