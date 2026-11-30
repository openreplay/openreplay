package projectsapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"openreplay/backend/internal/config/common"
	"openreplay/backend/pkg/conditions"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/server/api"

	"github.com/go-playground/validator/v10"
)

var errRoleRequired = errors.New("You need a different role to access this resource")

type handlersImpl struct {
	log           logger.Logger
	responser     api.Responser
	jsonSizeLimit int64
	conditions    conditions.Conditions
}

func NewHandlers(log logger.Logger, cfg *common.HTTP, responser api.Responser, conditions conditions.Conditions) (api.Handlers, error) {
	return &handlersImpl{
		log:           log,
		responser:     responser,
		conditions:    conditions,
		jsonSizeLimit: cfg.JsonSizeLimit, // TODO use config
	}, nil
}

func (e *handlersImpl) GetAll() []*api.Description {
	return []*api.Description{
		{"/{project}/conditions", "GET", e.getConditions, api.NoPermissions, api.DoNotTrack},
		{"/{project}/conditions", "POST", e.postConditions, api.NoPermissions, api.DoNotTrack},
	}
}

func (e *handlersImpl) getConditions(w http.ResponseWriter, r *http.Request) {
	startTime := time.Now()
	bodySize := 0

	projectID, err := api.GetProject(r)
	if err != nil {
		e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusBadRequest, err, startTime, r.URL.Path, bodySize)
		return
	}

	proConditions, err := e.conditions.GetProjectConditions(uint32(projectID))
	if err != nil {
		e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusInternalServerError, err, startTime, r.URL.Path, bodySize)
		return
	}

	e.responser.ResponseWithJSON(e.log, r.Context(), w, map[string]interface{}{"data": proConditions}, startTime, r.URL.Path, bodySize)
}

func (e *handlersImpl) postConditions(w http.ResponseWriter, r *http.Request) {
	startTime := time.Now()
	bodySize := 0

	if !api.GetUser(r).IsAdmin() {
		e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusUnauthorized, errRoleRequired, startTime, r.URL.Path, bodySize)
		return
	}

	bodyBytes, err := api.ReadBody(e.log, w, r, e.jsonSizeLimit)
	if err != nil {
		e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusRequestEntityTooLarge, err, startTime, r.URL.Path, bodySize)
		return
	}
	bodySize = len(bodyBytes)

	projectID, err := api.GetProject(r)
	if err != nil {
		e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusBadRequest, err, startTime, r.URL.Path, bodySize)
		return
	}

	req := &conditions.PostConditionsRequest{}
	if err := json.Unmarshal(bodyBytes, req); err != nil {
		e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusBadRequest, err, startTime, r.URL.Path, bodySize)
		return
	}

	reqValidator := validator.New()
	if err = reqValidator.Struct(req); err != nil {
		e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusBadRequest, err, startTime, r.URL.Path, bodySize)
		return
	}

	proConditions, err := e.conditions.UpdateConditions(uint32(projectID), req.SampleRate, req.ConditionalCapture, req.Conditions)
	if err != nil {
		e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusInternalServerError, err, startTime, r.URL.Path, bodySize)
		return
	}

	e.responser.ResponseWithJSON(e.log, r.Context(), w, map[string]interface{}{"data": proConditions}, startTime, r.URL.Path, bodySize)
}
