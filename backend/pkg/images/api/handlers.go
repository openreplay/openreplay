package api

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/klauspost/compress/gzip"

	config "openreplay/backend/internal/config/images"
	"openreplay/backend/pkg/cleanup/registry"
	"openreplay/backend/pkg/frames"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/queue/types"
	"openreplay/backend/pkg/server/api"
	"openreplay/backend/pkg/sessions"
	"openreplay/backend/pkg/token"
)

const frameHeaderSize = 12

type handlersImpl struct {
	log        logger.Logger
	cfg        *config.Config
	responser  api.Responser
	tokenizer  *token.Tokenizer
	sessions   sessions.Sessions
	producer   types.Producer
	cleanupReg registry.Registry
	unpacks    chan struct{}
}

func NewHandlers(cfg *config.Config, log logger.Logger, responser api.Responser, tokenizer *token.Tokenizer, sessions sessions.Sessions, producer types.Producer, cleanupReg registry.Registry) (api.Handlers, error) {
	parallelUnpacks := max(cfg.ParallelUnpacks, 1)
	return &handlersImpl{
		log:        log,
		cfg:        cfg,
		responser:  responser,
		tokenizer:  tokenizer,
		sessions:   sessions,
		producer:   producer,
		cleanupReg: cleanupReg,
		unpacks:    make(chan struct{}, parallelUnpacks),
	}, nil
}

func (h *handlersImpl) GetAll() []*api.Description {
	return []*api.Description{
		{"/v1/mobile/images", "POST", h.imagesUploaderHandlerMobile, api.NoPermissions, api.DoNotTrack},
	}
}

func (e *handlersImpl) imagesUploaderHandlerMobile(w http.ResponseWriter, r *http.Request) {
	startTime := time.Now()

	sessionData, err := e.tokenizer.ParseFromHTTPRequest(r)
	if err != nil {
		e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusUnauthorized, err, startTime, r.URL.Path, 0)
		return
	}
	r = r.WithContext(context.WithValue(r.Context(), "sessionID", fmt.Sprintf("%d", sessionData.ID)))

	if sessionData != nil && sessionData.ProjectID != 0 {
		r = r.WithContext(context.WithValue(r.Context(), "projectID", fmt.Sprintf("%d", sessionData.ProjectID)))
	}

	if r.Body == nil {
		e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusBadRequest, errors.New("request body is empty"), startTime, r.URL.Path, 0)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, e.cfg.FileSizeLimit)
	defer r.Body.Close()

	err = r.ParseMultipartForm(10 << 20)
	if errors.Is(err, http.ErrNotMultipart) || errors.Is(err, http.ErrMissingBoundary) {
		e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusUnsupportedMediaType, err, startTime, r.URL.Path, 0)
		return
	} else if err != nil {
		e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusInternalServerError, err, startTime, r.URL.Path, 0)
		return
	}

	isFrames := false
	if len(r.MultipartForm.Value["type"]) > 0 && r.MultipartForm.Value["type"][0] == "frames" {
		isFrames = true
	}

	if len(r.MultipartForm.File) > 0 {
		e.cleanupReg.Register(sessionData.ID, true, sessionData.ExpTime+registry.DeadlineGraceMs)
	}

	select {
	case e.unpacks <- struct{}{}:
		defer func() { <-e.unpacks }()
	case <-r.Context().Done():
		e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusServiceUnavailable, r.Context().Err(), startTime, r.URL.Path, 0)
		return
	}

	for _, fileHeaderList := range r.MultipartForm.File {
		for _, fileHeader := range fileHeaderList {
			file, err := fileHeader.Open()
			if err != nil {
				e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusInternalServerError, err, startTime, r.URL.Path, 0)
				return
			}

			data, err := io.ReadAll(file)
			if err != nil {
				file.Close()
				e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusInternalServerError, err, startTime, r.URL.Path, 0)
				return
			}
			file.Close()

			uncompressedStream, err := gzip.NewReader(bytes.NewReader(data))
			if err != nil {
				e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusInternalServerError, fmt.Errorf("can't unpack gzip: %s", err), startTime, r.URL.Path, 0)
				return
			}
			defer uncompressedStream.Close()
			unpacked, err := api.ReadLimited(uncompressedStream, e.cfg.UnpackedSizeLimit)
			if err != nil {
				code := http.StatusInternalServerError
				if errors.Is(err, api.ErrBodyTooLarge) {
					code = http.StatusRequestEntityTooLarge
				}
				e.responser.ResponseWithError(e.log, r.Context(), w, code, fmt.Errorf("can't unpack gzip: %w", err), startTime, r.URL.Path, 0)
				return
			}

			var framesBuf *bytes.Buffer
			var fileName string

			if isFrames {
				framesBuf = bytes.NewBuffer(unpacked)
			} else {
				framesBuf = bytes.NewBuffer(make([]byte, 0, len(unpacked)))
				tarReader := tar.NewReader(bytes.NewReader(unpacked))
				for {
					header, err := tarReader.Next()
					if err != nil {
						if err == io.EOF {
							break
						}
						e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusInternalServerError, fmt.Errorf("can't read tar header: %s", err), startTime, r.URL.Path, 0)
						return
					}

					if header.Typeflag != tar.TypeReg {
						e.log.Error(r.Context(), "ExtractTarGz: unknown type: %d in %s", header.Typeflag, header.Name)
						continue
					}
					name, ts, err := frames.ParseFrameName(header.Name)
					if err != nil {
						e.log.Error(r.Context(), "ExtractTarGz: can't parse time for %s: %s", header.Name, err)
						continue
					}
					if fileName == "" {
						fileName = name
					}
					if header.Size > e.cfg.UnpackedSizeLimit-int64(framesBuf.Len())-frameHeaderSize {
						e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusRequestEntityTooLarge, fmt.Errorf("can't unpack tar: %w", api.ErrBodyTooLarge), startTime, r.URL.Path, 0)
						return
					}
					prevLen := framesBuf.Len()
					if err := binary.Write(framesBuf, binary.LittleEndian, ts); err != nil {
						e.log.Error(r.Context(), "can't write frame's time for %s: %s", header.Name, err)
						framesBuf.Truncate(prevLen)
						continue
					}
					if err := binary.Write(framesBuf, binary.LittleEndian, uint32(header.Size)); err != nil {
						e.log.Error(r.Context(), "can't write frame's size for %s: %s", header.Name, err)
						framesBuf.Truncate(prevLen)
						continue
					}
					if _, err := framesBuf.ReadFrom(tarReader); err != nil {
						e.log.Error(r.Context(), "can't read frame for %s: %s", header.Name, err)
						framesBuf.Truncate(prevLen)
						continue
					}
				}
			}

			packedMessage, err := json.Marshal(&frames.Message{
				Name: fileName,
				Data: framesBuf.Bytes(),
			})
			if err != nil {
				e.log.Warn(r.Context(), "can't marshal screenshot message, err: %s", err)
				e.responser.ResponseWithError(e.log, r.Context(), w, http.StatusInternalServerError, err, startTime, r.URL.Path, 0)
				return
			}
			if err := e.producer.Produce(e.cfg.TopicRawImages, sessionData.ID, packedMessage); err != nil {
				e.log.Warn(r.Context(), "failed to send image to queue: %s", err)
			}
			e.responser.ResponseOK(e.log, r.Context(), w, startTime, r.URL.Path, 0)
			return
		}
	}
	e.log.Warn(r.Context(), "no images to upload")
	e.responser.ResponseOK(e.log, r.Context(), w, startTime, r.URL.Path, 0)
}
