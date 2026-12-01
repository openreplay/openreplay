package cards

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gorilla/mux"
)

func TestGetCardsPaginated_MineFilter(t *testing.T) {
	tests := []struct {
		name     string
		query    string
		wantMine bool
	}{
		{"absent", "", false},
		{"true", "mine=true", true},
		{"one", "mine=1", true},
		{"false", "mine=false", false},
		{"invalid", "mine=yes", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			fc := &fakeCards{}
			fr := &fakeResponser{}
			h := newTestHandlers(fc, fr, nil)

			req := withUser(httptest.NewRequest(http.MethodGet, "/1/cards?"+tt.query, nil))
			req = mux.SetURLVars(req, map[string]string{"projectId": "1"})
			w := httptest.NewRecorder()
			h.getCardsPaginated(w, req)

			if w.Code != http.StatusOK {
				t.Fatalf("status = %d, err = %v", w.Code, fr.lastErr)
			}
			if got := fc.listFilters.IsMine(); got != tt.wantMine {
				t.Errorf("IsMine() = %v, want %v", got, tt.wantMine)
			}
			if fc.listUserID != 1 {
				t.Errorf("userID = %d, want 1", fc.listUserID)
			}
		})
	}
}

func TestCardListFilter_MineIsSupported(t *testing.T) {
	f := CardListFilter{Filters: map[string]interface{}{"mine": true}}
	if err := ValidateStruct(f); err != nil {
		t.Fatalf("validate: %v", err)
	}
	if !f.IsMine() {
		t.Error("IsMine() = false, want true")
	}
}
