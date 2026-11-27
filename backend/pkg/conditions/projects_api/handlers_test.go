package projectsapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"

	"openreplay/backend/pkg/conditions"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/server/user"
)

type fakeConditions struct {
	conditions.Conditions
}

type fakeResponser struct{}

func (fakeResponser) ResponseOK(_ logger.Logger, _ context.Context, w http.ResponseWriter, _ time.Time, _ string, _ int) {
	w.WriteHeader(http.StatusOK)
}

func (fakeResponser) ResponseWithJSON(_ logger.Logger, _ context.Context, w http.ResponseWriter, _ interface{}, _ time.Time, _ string, _ int) {
	w.WriteHeader(http.StatusOK)
}

func (fakeResponser) ResponseWithError(_ logger.Logger, _ context.Context, w http.ResponseWriter, code int, _ error, _ time.Time, _ string, _ int) {
	w.WriteHeader(code)
}

func TestPostConditionsRequiresAdmin(t *testing.T) {
	tests := []struct {
		role     string
		body     string
		wantCode int
	}{
		{"member", `{"rate":50}`, http.StatusUnauthorized},
		{"service", `{"rate":50}`, http.StatusUnauthorized},
		{"admin", `{"rate":101}`, http.StatusBadRequest},
		{"owner", `{"rate":101}`, http.StatusBadRequest},
	}
	h := &handlersImpl{log: logger.New(), responser: fakeResponser{}, jsonSizeLimit: 1 << 20, conditions: &fakeConditions{}}
	for _, tt := range tests {
		t.Run(tt.role, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPost, "/1/conditions", strings.NewReader(tt.body))
			r = mux.SetURLVars(r, map[string]string{"project": "1"})
			r = r.WithContext(context.WithValue(r.Context(), "userData", &user.User{ID: 1, Role: tt.role}))
			w := httptest.NewRecorder()
			h.postConditions(w, r)
			if w.Code != tt.wantCode {
				t.Fatalf("role %q: got %d, want %d", tt.role, w.Code, tt.wantCode)
			}
		})
	}
}
