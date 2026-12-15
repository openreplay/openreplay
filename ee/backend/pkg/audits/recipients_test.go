package audits

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

// fakeMembers allows the ids it holds.
type fakeMembers map[uint64]bool

func (f fakeMembers) Allowed(_ int, ids []uint64) (map[uint64]bool, error) {
	out := map[uint64]bool{}
	for _, id := range ids {
		if f[id] {
			out[id] = true
		}
	}
	return out, nil
}

func TestCreateRejectsABadRecipientsList(t *testing.T) {
	many := make([]uint64, maxRecipients+1)
	for i := range many {
		many[i] = uint64(i + 1)
	}
	for name, ids := range map[string][]uint64{"too many": many, "duplicate": {2, 2}, "zero id": {0}} {
		req := chaptersReq("web")
		req.NotifyUserIDs = ids
		if err := ValidateCreate(req); !errors.Is(err, ErrInvalidConfig) {
			t.Errorf("%s: err = %v, want ErrInvalidConfig", name, err)
		}
	}
	ok := chaptersReq("web")
	ok.NotifyUserIDs = []uint64{2, 1}
	if err := ValidateCreate(ok); err != nil {
		t.Errorf("a short distinct list: %v", err)
	}
}

func TestResolveEmailsOnlyThoseWhoMayReceiveTheReport(t *testing.T) {
	e := clockEstimator(&fakeCounter{matched: 10, total: 10}, &fakeSegments{}, false).WithMembers(fakeMembers{2: true})
	resolve := func(req *CreateRequest) (ResolvedConfig, error) {
		r, _, err := e.Resolve(context.Background(), 7, 1, req)
		return r, err
	}

	req := chaptersReq("web")
	req.NotifyUserIDs = []uint64{2, 1}
	got, err := resolve(req)
	if err != nil || !got.Notify || len(got.NotifyUserIDs) != 2 || got.NotifyUserIDs[0] != 2 || got.NotifyUserIDs[1] != 1 {
		t.Errorf("a member and the creator: %v %v (err %v)", got.NotifyUserIDs, got.Notify, err)
	}

	req = chaptersReq("web")
	req.NotifyUserIDs = []uint64{2, 3}
	if _, err := resolve(req); !errors.Is(err, ErrInvalidConfig) || !strings.Contains(err.Error(), "3") {
		t.Errorf("someone who cannot open the project: err = %v, want a 400 naming 3", err)
	}

	req = chaptersReq("web")
	req.NotifyUserIDs, req.KeepValidRecipients = []uint64{2, 3}, true
	if got, err := resolve(req); err != nil || len(got.NotifyUserIDs) != 1 || got.NotifyUserIDs[0] != 2 {
		t.Errorf("a rerun's copied list keeps who still qualifies: %v (err %v)", got.NotifyUserIDs, err)
	}

	on := true
	req = chaptersReq("web")
	req.Notify = &on
	if got, err := resolve(req); err != nil || len(got.NotifyUserIDs) != 1 || got.NotifyUserIDs[0] != 1 || !got.Notify {
		t.Errorf("legacy notify: true is the creator alone: %v (err %v)", got.NotifyUserIDs, err)
	}

	if got, err := resolve(chaptersReq("web")); err != nil || got.Notify || len(got.NotifyUserIDs) != 0 {
		t.Errorf("nobody by default: %v %v (err %v)", got.NotifyUserIDs, got.Notify, err)
	}
}

func TestPatchRecipients(t *testing.T) {
	ids := []uint64{2, 3}
	on := true
	dup := []uint64{2, 2}
	cases := []struct {
		name string
		body string
		req  PatchRequest
		ok   bool
	}{
		{"a new list", `{"notifyUserIds":[2,3]}`, PatchRequest{NotifyUserIDs: &ids}, true},
		{"the legacy flag", `{"notify":true}`, PatchRequest{Notify: &on}, true},
		{"both at once", `{"notify":true,"notifyUserIds":[2,3]}`, PatchRequest{Notify: &on, NotifyUserIDs: &ids}, false},
		{"duplicates", `{"notifyUserIds":[2,2]}`, PatchRequest{NotifyUserIDs: &dup}, false},
	}
	for _, c := range cases {
		var raw map[string]json.RawMessage
		if err := json.Unmarshal([]byte(c.body), &raw); err != nil {
			t.Fatal(err)
		}
		err := ValidatePatch(&c.req, raw)
		if (err == nil) != c.ok {
			t.Errorf("%s: err = %v, want ok=%v", c.name, err, c.ok)
		}
	}
}
