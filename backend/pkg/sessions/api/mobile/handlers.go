package mobile

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/Masterminds/semver"
	"github.com/klauspost/compress/gzip"

	httpCfg "openreplay/backend/internal/config/http"
	"openreplay/backend/internal/http/geoip"
	"openreplay/backend/internal/http/ios"
	"openreplay/backend/internal/http/uaparser"
	"openreplay/backend/internal/http/uuid"
	"openreplay/backend/pkg/cleanup/registry"
	"openreplay/backend/pkg/conditions"
	"openreplay/backend/pkg/db/postgres"
	"openreplay/backend/pkg/flakeid"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/messages"
	webmetrics "openreplay/backend/pkg/metrics/web"
	"openreplay/backend/pkg/projects"
	"openreplay/backend/pkg/queue/types"
	"openreplay/backend/pkg/server/api"
	"openreplay/backend/pkg/sessions"
	"openreplay/backend/pkg/token"
)

const maxTrackerVersionLen = 255

func checkMobileTrackerVersion(ver string) bool {
	c, err := semver.NewConstraint(">=1.0.9")
	if err != nil {
		return false
	}
	// Check for beta version
	parts := strings.Split(ver, "-")
	if len(parts) > 1 {
		ver = parts[0]
	}
	v, err := semver.NewVersion(ver)
	if err != nil {
		return false
	}
	return c.Check(v)
}

type handlersImpl struct {
	log        logger.Logger
	cfg        *httpCfg.Config
	responser  api.Responser
	producer   types.Producer
	projects   projects.Projects
	sessions   sessions.Sessions
	uaParser   *uaparser.UAParser
	geoIP      geoip.GeoParser
	tokenizer  *token.Tokenizer
	conditions conditions.Conditions
	flaker     *flakeid.Flaker
	cleanupReg registry.Registry
	metrics    webmetrics.Web
}

func NewHandlers(cfg *httpCfg.Config, log logger.Logger, responser api.Responser, producer types.Producer, projects projects.Projects,
	sessions sessions.Sessions, uaParser *uaparser.UAParser, geoIP geoip.GeoParser, tokenizer *token.Tokenizer,
	conditions conditions.Conditions, flaker *flakeid.Flaker, cleanupReg registry.Registry, metrics webmetrics.Web) (api.Handlers, error) {
	return &handlersImpl{
		log:        log,
		cfg:        cfg,
		responser:  responser,
		producer:   producer,
		projects:   projects,
		sessions:   sessions,
		uaParser:   uaParser,
		geoIP:      geoIP,
		tokenizer:  tokenizer,
		conditions: conditions,
		flaker:     flaker,
		cleanupReg: cleanupReg,
		metrics:    metrics,
	}, nil
}

func (e *handlersImpl) rejectStart(w http.ResponseWriter, r *http.Request, code int, err error, startTime time.Time, reason string) {
	e.metrics.IncreaseStartRejects("mobile", reason)
	e.responser.ResponseWithError(e.log, r.Context(), w, code, err, startTime, r.URL.Path, 0)
}

func (e *handlersImpl) GetAll() []*api.Description {
	return []*api.Description{
		{"/v1/mobile/start", "POST", e.startMobileSessionHandler, api.NoPermissions, api.DoNotTrack},
		{"/v1/mobile/i", "POST", e.pushMobileMessagesHandler, api.NoPermissions, api.DoNotTrack},
		{"/v1/mobile/late", "POST", e.pushMobileLateMessagesHandler, api.NoPermissions, api.DoNotTrack},
	}
}

func (e *handlersImpl) startMobileSessionHandler(w http.ResponseWriter, r *http.Request) {
	startTime := time.Now()

	if r.Body == nil {
		e.rejectStart(w, r, http.StatusBadRequest, errors.New("request body is empty"), startTime, webmetrics.RejectEmptyBody)
		return
	}
	body := http.MaxBytesReader(w, r.Body, e.cfg.JsonSizeLimit)
	defer body.Close()

	req := &StartMobileSessionRequest{}
	if err := json.NewDecoder(body).Decode(req); err != nil {
		e.rejectStart(w, r, http.StatusBadRequest, err, startTime, webmetrics.RejectBadJSON)
		return
	}

	if len(req.TrackerVersion) > maxTrackerVersionLen {
		e.rejectStart(w, r, http.StatusUpgradeRequired, errors.New("tracker version is too long"), startTime, webmetrics.RejectTrackerOutdated)
		return
	}

	// Add tracker version to context
	r = r.WithContext(context.WithValue(r.Context(), "tracker", req.TrackerVersion))

	if req.ProjectKey == nil {
		e.rejectStart(w, r, http.StatusForbidden, errors.New("projectKey value required"), startTime, webmetrics.RejectNoProjectKey)
		return
	}

	p, err := e.projects.GetProjectByKey(*req.ProjectKey)
	if err != nil {
		if postgres.IsNoRowsErr(err) {
			logErr := fmt.Errorf("project doesn't exist or is not active, key: %s", *req.ProjectKey)
			e.rejectStart(w, r, http.StatusNotFound, logErr, startTime, webmetrics.RejectProjectNotFound)
		} else {
			e.log.Error(r.Context(), "failed to get project by key: %s, err: %s", *req.ProjectKey, err)
			e.rejectStart(w, r, http.StatusInternalServerError, errors.New("can't find a project"), startTime, webmetrics.RejectProjectError)
		}
		return
	}

	// Add projectID to context
	r = r.WithContext(context.WithValue(r.Context(), "projectID", fmt.Sprintf("%d", p.ProjectID)))

	// Check if the project supports mobile sessions
	if !p.IsMobile() {
		e.rejectStart(w, r, http.StatusForbidden, errors.New("project doesn't support mobile sessions"), startTime, webmetrics.RejectPlatformUnsupported)
		return
	}

	if !checkMobileTrackerVersion(req.TrackerVersion) {
		e.rejectStart(w, r, http.StatusUpgradeRequired, errors.New("tracker version not supported"), startTime, webmetrics.RejectTrackerOutdated)
		return
	}

	userUUID := uuid.GetUUID(req.UserUUID)
	tokenData, err := e.tokenizer.Parse(req.Token)

	if err != nil || (tokenData.ProjectID != 0 && tokenData.ProjectID != p.ProjectID) { // Starting the new one
		dice := byte(rand.Intn(100)) // [0, 100)
		// Use condition rate if it's set
		if req.Condition != "" {
			rate, err := e.conditions.GetRate(p.ProjectID, req.Condition, int(p.SampleRate))
			if err != nil {
				e.log.Warn(r.Context(), "can't get condition rate, condition: %s, err: %s", req.Condition, err)
			} else {
				p.SampleRate = byte(rate)
			}
		}
		if dice >= p.SampleRate {
			e.rejectStart(w, r, http.StatusForbidden, fmt.Errorf("capture rate miss, rate: %d", p.SampleRate), startTime, webmetrics.RejectSampleRateMiss)
			return
		}

		ua := e.uaParser.ParseFromHTTPRequest(r)
		if ua == nil {
			if r.Context().Err() != nil {
				return
			}
			e.rejectStart(w, r, http.StatusForbidden, fmt.Errorf("browser not recognized, user-agent: %s", r.Header.Get("User-Agent")), startTime, webmetrics.RejectBrowserUnrecognized)
			return
		}
		sessionID, err := e.flaker.Compose(uint64(startTime.UnixMilli()))
		if err != nil {
			e.rejectStart(w, r, http.StatusInternalServerError, err, startTime, webmetrics.RejectInternalError)
			return
		}

		expTime := startTime.Add(time.Duration(p.MaxSessionDuration) * time.Millisecond)
		tokenData = &token.TokenData{ID: sessionID, ExpTime: expTime.UnixMilli(), ProjectID: p.ProjectID}

		// Add sessionID to context
		r = r.WithContext(context.WithValue(r.Context(), "sessionID", fmt.Sprintf("%d", sessionID)))

		geoInfo := e.geoIP.ExtractGeoData(r)
		deviceType, platform, os := ios.GetIOSDeviceType(req.UserDevice), "ios", "IOS"
		if req.Platform != "" && req.Platform != "ios" {
			deviceType = req.UserDeviceType
			platform = req.Platform
			os = "Android"
		}

		if !req.DoNotRecord {
			if err := e.sessions.Add(&sessions.Session{
				SessionID:            sessionID,
				Platform:             platform,
				Timestamp:            req.Timestamp,
				Timezone:             req.Timezone,
				ProjectID:            p.ProjectID,
				TrackerVersion:       req.TrackerVersion,
				RevID:                req.RevID,
				UserUUID:             userUUID,
				UserOS:               os,
				UserOSVersion:        req.UserOSVersion,
				UserDevice:           ios.MapIOSDevice(req.UserDevice),
				UserDeviceType:       deviceType,
				UserCountry:          geoInfo.Country,
				UserState:            geoInfo.State,
				UserCity:             geoInfo.City,
				UserDeviceMemorySize: req.DeviceMemory,
				UserDeviceHeapSize:   req.DeviceMemory,
				ScreenWidth:          req.Width,
				ScreenHeight:         req.Height,
			}); err != nil {
				e.log.Warn(r.Context(), "failed to add mobile session to DB: %s", err)
			}

			sessStart := &messages.MobileSessionStart{
				Timestamp:      req.Timestamp,
				ProjectID:      uint64(p.ProjectID),
				TrackerVersion: req.TrackerVersion,
				RevID:          req.RevID,
				UserUUID:       userUUID,
				UserOS:         os,
				UserOSVersion:  req.UserOSVersion,
				UserDevice:     ios.MapIOSDevice(req.UserDevice),
				UserDeviceType: deviceType,
				UserCountry:    geoInfo.Pack(),
			}

			if err := e.producer.Produce(e.cfg.TopicRawMobile, tokenData.ID, sessStart.Encode()); err != nil {
				e.log.Error(r.Context(), "failed to send mobile sessionStart event to queue: %s", err)
			}
		}
	} else {
		tokenData.ProjectID = p.ProjectID // legacy token without project part
	}

	e.responser.ResponseWithJSON(e.log, r.Context(), w, &StartMobileSessionResponse{
		Token:           e.tokenizer.Compose(*tokenData),
		UserUUID:        userUUID,
		SessionID:       strconv.FormatUint(tokenData.ID, 10),
		BeaconSizeLimit: e.cfg.BeaconSizeLimit,
		ImageQuality:    e.cfg.MobileQuality,
		FrameRate:       e.cfg.MobileFps,
		ProjectID:       strconv.FormatUint(uint64(p.ProjectID), 10),
		FramesSupport:   true,
	}, startTime, r.URL.Path, 0)
}

func (e *handlersImpl) pushMobileMessagesHandler(w http.ResponseWriter, r *http.Request) {
	startTime := time.Now()

	sessionData, err := e.tokenizer.ParseFromHTTPRequest(r)
	if sessionData != nil {
		r = r.WithContext(context.WithValue(r.Context(), "sessionID", fmt.Sprintf("%d", sessionData.ID)))
	}
	if err != nil {
		e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusUnauthorized, err, startTime, r.URL.Path, 0)
		return
	}

	// Add sessionID and projectID to context
	if sessionData != nil && sessionData.ProjectID != 0 {
		r = r.WithContext(context.WithValue(r.Context(), "projectID", fmt.Sprintf("%d", sessionData.ProjectID)))
	}

	e.pushMessages(w, r, sessionData, e.cfg.TopicRawMobile)
}

func (e *handlersImpl) pushMobileLateMessagesHandler(w http.ResponseWriter, r *http.Request) {
	startTime := time.Now()
	sessionData, err := e.tokenizer.ParseFromHTTPRequest(r)
	if sessionData != nil {
		r = r.WithContext(context.WithValue(r.Context(), "sessionID", fmt.Sprintf("%d", sessionData.ID)))
	}

	if err != nil && err != token.EXPIRED {
		e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusUnauthorized, err, startTime, r.URL.Path, 0)
		return
	}
	// Check timestamps here?
	e.pushMessages(w, r, sessionData, e.cfg.TopicRawMobile)
}

func (e *handlersImpl) pushMessages(w http.ResponseWriter, r *http.Request, sessionData *token.TokenData, topicName string) {
	start := time.Now()
	body := http.MaxBytesReader(w, r.Body, e.cfg.BeaconSizeLimit)
	defer body.Close()

	var reader io.ReadCloser
	var err error

	switch r.Header.Get("Content-Encoding") {
	case "gzip":
		reader, err = gzip.NewReader(body)
		if err != nil {
			e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusInternalServerError, err, start, r.URL.Path, 0)
			return
		}
		defer reader.Close()
	default:
		reader = body
	}
	buf, err := api.ReadLimited(reader, e.cfg.BeaconSizeLimit)
	if err != nil {
		code := http.StatusInternalServerError
		if errors.Is(err, api.ErrBodyTooLarge) {
			code = http.StatusRequestEntityTooLarge
		}
		e.responser.ResponseWithError(e.log, r.Context(), w, code, err, start, r.URL.Path, 0)
		return
	}
	if messages.IsSessionEndSignal(buf) {
		e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusBadRequest, errors.New("session end can't be sent by a tracker"), start, r.URL.Path, 0)
		return
	}
	if len(buf) > 0 {
		e.cleanupReg.Register(sessionData.ID, true, sessionData.ExpTime+registry.DeadlineGraceMs)
	}
	if err := e.producer.Produce(topicName, sessionData.ID, buf); err != nil {
		e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusInternalServerError, err, start, r.URL.Path, 0)
		return
	}
	w.WriteHeader(http.StatusOK)
	e.log.Info(r.Context(), "response ok")
}
