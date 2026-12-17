package cards

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gorilla/mux"
)

func TestGetCardsPaginated_ScopeFilter(t *testing.T) {
	tests := []struct {
		name     string
		query    string
		wantCode int
		wantMine bool
		wantTeam bool
	}{
		{"absent", "", http.StatusOK, false, false},
		{"mine true", "mine=true", http.StatusOK, true, false},
		{"mine one", "mine=1", http.StatusOK, true, false},
		{"mine false", "mine=false", http.StatusOK, false, false},
		{"mine invalid", "mine=yes", http.StatusOK, false, false},
		{"scope all", "scope=all", http.StatusOK, false, false},
		{"scope mine", "scope=mine", http.StatusOK, true, false},
		{"scope team", "scope=team", http.StatusOK, false, true},
		{"scope wins over mine", "mine=true&scope=team", http.StatusOK, false, true},
		{"scope invalid", "scope=others", http.StatusBadRequest, false, false},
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

			if w.Code != tt.wantCode {
				t.Fatalf("status = %d, want %d, err = %v", w.Code, tt.wantCode, fr.lastErr)
			}
			if tt.wantCode != http.StatusOK {
				return
			}
			if got := fc.listFilters.IsMine(); got != tt.wantMine {
				t.Errorf("IsMine() = %v, want %v", got, tt.wantMine)
			}
			if got := fc.listFilters.IsTeam(); got != tt.wantTeam {
				t.Errorf("IsTeam() = %v, want %v", got, tt.wantTeam)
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

func TestCardListFilter_TeamIsSupported(t *testing.T) {
	f := CardListFilter{Filters: map[string]interface{}{"team": true}}
	if err := ValidateStruct(f); err != nil {
		t.Fatalf("validate: %v", err)
	}
	if !f.IsTeam() || f.IsMine() {
		t.Errorf("IsTeam() = %v, IsMine() = %v, want true, false", f.IsTeam(), f.IsMine())
	}
}
