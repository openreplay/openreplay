package tracer

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"

	"github.com/gorilla/mux"

	"openreplay/backend/pkg/server/api"
	"openreplay/backend/pkg/server/tenant"
	"openreplay/backend/pkg/server/user"
)

type statusWriter struct {
	http.ResponseWriter
	statusCode int
}

func (w *statusWriter) WriteHeader(statusCode int) {
	w.statusCode = statusCode
	w.ResponseWriter.WriteHeader(statusCode)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.statusCode == 0 {
		w.statusCode = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

func (t *tracerImpl) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !t.isTracked(r) {
			next.ServeHTTP(w, r)
			return
		}
		var bodyBytes []byte
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			// Read body and restore the io.ReadCloser to its original state
			var err error
			bodyBytes, err = io.ReadAll(r.Body)
			if err != nil {
				http.Error(w, "can't read body", http.StatusBadRequest)
				return
			}
			r.Body = io.NopCloser(bytes.NewBuffer(bodyBytes))
		}
		// Use custom response writer to get the status code
		sw := &statusWriter{ResponseWriter: w}
		// Serve the request
		next.ServeHTTP(sw, r)
		t.logRequest(r, bodyBytes, sw.statusCode)
	})
}

func (t *tracerImpl) isTracked(r *http.Request) bool {
	pathTemplate, err := mux.CurrentRoute(r).GetPathTemplate()
	if err != nil {
		return false
	}
	action, ok := t.routeMatch[r.Method+pathTemplate]
	return ok && action != api.DoNotTrack
}

func (t *tracerImpl) logRequest(r *http.Request, bodyBytes []byte, statusCode int) {
	pathTemplate, err := mux.CurrentRoute(r).GetPathTemplate()
	if err != nil {
		t.log.Error(r.Context(), "failed to get path template: %s", err)
	}
	t.log.Debug(r.Context(), "path template: %s", pathTemplate)
	if _, ok := t.routeMatch[r.Method+pathTemplate]; !ok {
		t.log.Debug(r.Context(), "no match for route: %s %s", r.Method, pathTemplate)
		return
	}
	// Convert the parameters to json
	query := r.URL.Query()
	params := make(map[string]interface{})
	for key, values := range query {
		if len(values) > 1 {
			params[key] = values
		} else {
			params[key] = values[0]
		}
	}
	redactValue(params)
	jsonData, err := json.Marshal(params)
	if err != nil {
		t.log.Error(r.Context(), "failed to marshal query parameters: %s", err)
	}
	requestData := &RequestData{
		Action:     t.routeMatch[r.Method+pathTemplate],
		Method:     r.Method,
		PathFormat: pathTemplate,
		Endpoint:   r.URL.Path,
		Payload:    redactPayload(bodyBytes),
		Parameters: jsonData,
		Status:     statusCode,
	}
	if projectID, err := api.GetProject(r); err == nil {
		requestData.ProjectID = &projectID
	} else if projectID, ok := r.Context().Value("apiKeyProjectID").(uint32); ok {
		requestData.ProjectID = &projectID
	}
	if userData, ok := r.Context().Value("userData").(*user.User); ok && userData != nil {
		t.trace(userData, requestData)
	} else if tenantData, ok := r.Context().Value("tenantData").(*tenant.Tenant); ok && tenantData != nil {
		t.traceApiKey(tenantData, requestData)
	} else {
		return
	}
	t.log.Debug(r.Context(), "request data: %v", requestData)
}
