package api

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"time"

	config "openreplay/backend/internal/config/canvases"
	"openreplay/backend/internal/http/util"
	"openreplay/backend/pkg/cleanup/registry"
	"openreplay/backend/pkg/frames"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/queue/types"
	"openreplay/backend/pkg/server/api"
	"openreplay/backend/pkg/sessions"
	"openreplay/backend/pkg/token"
)

type handlersImpl struct {
	log        logger.Logger
	cfg        *config.Config
	responser  api.Responser
	tokenizer  *token.Tokenizer
	sessions   sessions.Sessions
	producer   types.Producer
	cleanupReg registry.Registry
}

func NewHandlers(cfg *config.Config, log logger.Logger, responser api.Responser, tokenizer *token.Tokenizer, sessions sessions.Sessions, producer types.Producer, cleanupReg registry.Registry) (api.Handlers, error) {
	return &handlersImpl{
		log:        log,
		cfg:        cfg,
		responser:  responser,
		tokenizer:  tokenizer,
		sessions:   sessions,
		producer:   producer,
		cleanupReg: cleanupReg,
	}, nil
}

func (h *handlersImpl) GetAll() []*api.Description {
	return []*api.Description{
		{"/v1/web/images", "POST", h.imagesUploaderHandlerWeb, api.NoPermissions, api.DoNotTrack},
	}
}

// framesFileName is the only accepted shape for a client-supplied frames file name.
// Go's multipart parser already strips directory components (RFC 7578 §4.2);
// this keeps the guarantee explicit instead of relying on stdlib behaviour.
var framesFileName = regexp.MustCompile(`^[0-9A-Za-z_.-]+\.frames$`)

func (h *handlersImpl) imagesUploaderHandlerWeb(w http.ResponseWriter, r *http.Request) {
	startTime := time.Now()

	sessionData, err := h.tokenizer.ParseFromHTTPRequest(r)
	if err != nil {
		h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusUnauthorized, err, startTime, r.URL.Path, 0)
		return
	}
	r = r.WithContext(context.WithValue(r.Context(), "sessionID", fmt.Sprintf("%d", sessionData.ID)))
	if info, err := h.sessions.Get(sessionData.ID); err == nil {
		r = r.WithContext(context.WithValue(r.Context(), "projectID", fmt.Sprintf("%d", info.ProjectID)))
	}

	if r.Body == nil {
		h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusBadRequest, errors.New("request body is empty"), startTime, r.URL.Path, 0)
		return
	}
	// ParseMultipartForm's argument only caps in-memory buffering; the total body size must be bounded separately.
	r.Body = http.MaxBytesReader(w, r.Body, h.cfg.FileSizeLimit)
	defer r.Body.Close()

	err = r.ParseMultipartForm(h.cfg.FileSizeLimit)
	var maxBytesErr *http.MaxBytesError
	if errors.Is(err, http.ErrNotMultipart) || errors.Is(err, http.ErrMissingBoundary) {
		h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusUnsupportedMediaType, err, startTime, r.URL.Path, 0)
		return
	} else if errors.As(err, &maxBytesErr) {
		h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusRequestEntityTooLarge, err, startTime, r.URL.Path, 0)
		return
	} else if err != nil {
		h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusInternalServerError, err, startTime, r.URL.Path, 0)
		return
	}

	isFrames := false
	if len(r.MultipartForm.Value["type"]) > 0 && r.MultipartForm.Value["type"][0] == "frames" {
		isFrames = true
	}

	if len(r.MultipartForm.File) > 0 {
		h.cleanupReg.Register(sessionData.ID, false, sessionData.ExpTime+registry.DeadlineGraceMs)
	}

	framesBuf := bytes.NewBuffer([]byte{})
	msg := frames.Message{}

	// Iterate over uploaded files
	for _, fileHeaderList := range r.MultipartForm.File {
		for _, fileHeader := range fileHeaderList {
			if !frames.IsValidName(fileHeader.Filename) {
				h.log.Error(r.Context(), "invalid canvas file name: %d bytes", len(fileHeader.Filename))
				if isFrames {
					h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusUnsupportedMediaType, errors.New("invalid frames file name"), startTime, r.URL.Path, 0)
					return
				}
				continue
			}
			file, err := fileHeader.Open()
			if err != nil {
				h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusInternalServerError, err, startTime, r.URL.Path, 0)
				return
			}

			// Read the file content
			fileBytes, err := io.ReadAll(file)
			if err != nil {
				file.Close()
				h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusInternalServerError, err, startTime, r.URL.Path, 0)
				return
			}
			file.Close()

			fileName := util.SafeString(fileHeader.Filename)

			if isFrames {
				if !framesFileName.MatchString(fileName) {
					h.log.Error(r.Context(), "invalid frames file name: %s", fileName)
					h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusUnsupportedMediaType, errors.New("invalid frames file name"), startTime, r.URL.Path, 0)
					return
				}

				data, err := json.Marshal(&frames.Message{
					Name: fileName,
					Data: fileBytes,
				})
				if err != nil {
					h.log.Warn(r.Context(), "can't marshal screenshot message, err: %s", err)
					h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusInternalServerError, err, startTime, r.URL.Path, 0)
					return
				}
				if err := h.producer.Produce(h.cfg.TopicCanvasImages, sessionData.ID, data); err != nil {
					h.log.Warn(r.Context(), "can't send screenshot message to queue, err: %s", err)
				}
				h.responser.ResponseOK(h.log, r.Context(), w, startTime, r.URL.Path, 0)
				return
			}

			baseName, ts, err := frames.ParseFrameName(fileName)
			if err != nil {
				h.log.Error(r.Context(), "can't parse canvas name %s: %s", fileName, err)
				continue
			}
			if msg.Name == "" {
				msg.Name = baseName
			}
			if err := binary.Write(framesBuf, binary.LittleEndian, ts); err != nil {
				h.log.Error(r.Context(), "can't write frame's time for %s: %s", fileName, err)
			}
			if err := binary.Write(framesBuf, binary.LittleEndian, uint32(len(fileBytes))); err != nil {
				h.log.Error(r.Context(), "can't write frame's size for %s: %s", fileName, err)
			}
			framesBuf.Write(fileBytes)
		}
	}

	if framesBuf.Len() == 0 {
		h.log.Warn(r.Context(), "no frames to upload")
		h.responser.ResponseOK(h.log, r.Context(), w, startTime, r.URL.Path, 0)
		return
	}

	h.log.Debug(r.Context(), "uploading image, name: %s", msg.Name)

	msg.Data = framesBuf.Bytes()
	data, err := json.Marshal(&msg)
	if err != nil {
		h.log.Warn(r.Context(), "can't marshal screenshot message, err: %s", err)
		h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusInternalServerError, err, startTime, r.URL.Path, 0)
		return
	}
	if err := h.producer.Produce(h.cfg.TopicCanvasImages, sessionData.ID, data); err != nil {
		h.log.Warn(r.Context(), "can't send screenshot message to queue, err: %s", err)
	}

	h.responser.ResponseOK(h.log, r.Context(), w, startTime, r.URL.Path, 0)
}
