package cards

import (
	"encoding/json"
	"testing"

	"github.com/go-playground/validator/v10"

	"openreplay/backend/pkg/analytics/model"
)

func TestCardInfoLoadsLegacyStringBreakdowns(t *testing.T) {
	raw := []byte(`{"rows":null,"breakdowns":["userCountry","currentPath"]}`)
	var info CardInfo
	if err := json.Unmarshal(raw, &info); err != nil {
		t.Fatalf("unmarshal legacy card_info: %v", err)
	}
	if len(info.Breakdowns) != 2 {
		t.Fatalf("got %d breakdowns, want 2", len(info.Breakdowns))
	}
	want := []model.Breakdown{{Name: "userCountry"}, {Name: "currentPath"}}
	for i := range want {
		if info.Breakdowns[i] != want[i] {
			t.Errorf("breakdowns[%d] = %+v, want %+v", i, info.Breakdowns[i], want[i])
		}
	}
}

func TestCardInfoSavesObjectBreakdowns(t *testing.T) {
	info := CardInfo{Breakdowns: []model.Breakdown{{Name: "planType", IsEvent: true, DataType: "string"}}}
	data, err := json.Marshal(info)
	if err != nil {
		t.Fatalf("marshal card_info: %v", err)
	}
	var back CardInfo
	if err := json.Unmarshal(data, &back); err != nil {
		t.Fatalf("unmarshal card_info: %v", err)
	}
	if len(back.Breakdowns) != 1 || back.Breakdowns[0] != info.Breakdowns[0] {
		t.Fatalf("round trip changed breakdowns: %+v", back.Breakdowns)
	}
	var shape struct {
		Breakdowns []map[string]any `json:"breakdowns"`
	}
	if err := json.Unmarshal(data, &shape); err != nil {
		t.Fatalf("unmarshal shape: %v", err)
	}
	for _, key := range []string{"name", "isEvent", "autoCaptured", "dataType"} {
		if _, ok := shape.Breakdowns[0][key]; !ok {
			t.Errorf("serialized breakdown missing key %q", key)
		}
	}
}

func TestCardBreakdownValidation(t *testing.T) {
	tests := []struct {
		name       string
		breakdowns []model.Breakdown
		wantErr    bool
	}{
		{"empty", nil, false},
		{"three", []model.Breakdown{{Name: "a"}, {Name: "b"}, {Name: "c"}}, false},
		{"four", []model.Breakdown{{Name: "a"}, {Name: "b"}, {Name: "c"}, {Name: "d"}}, true},
		{"duplicate name", []model.Breakdown{{Name: "a"}, {Name: "a", IsEvent: true}}, true},
		{"empty name", []model.Breakdown{{Name: ""}}, true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := GetValidator().Struct(CardInfo{Breakdowns: tt.breakdowns})
			if (err != nil) != tt.wantErr {
				t.Errorf("validation error = %v, wantErr %v", err, tt.wantErr)
			}
		})
	}
}

func TestCardInfoKeepsLegacyStringShapeOnSave(t *testing.T) {
	data, err := json.Marshal(CardInfo{Breakdowns: []model.Breakdown{{Name: "userCountry"}}})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var shape struct {
		Breakdowns []any `json:"breakdowns"`
	}
	if err := json.Unmarshal(data, &shape); err != nil {
		t.Fatalf("unmarshal shape: %v", err)
	}
	if got, ok := shape.Breakdowns[0].(string); !ok || got != "userCountry" {
		t.Errorf("plain breakdown serialized as %#v, want the bare string", shape.Breakdowns[0])
	}
}

func TestValidateCardFieldsTags(t *testing.T) {
	v := validator.New()
	v.RegisterStructValidation(ValidateCardFields, CardBase{})
	card := func(metricType, metricOf, viewType string) CardBase {
		return CardBase{
			Name: "card", MetricType: metricType, MetricOf: metricOf, MetricFormat: "userCount", ViewType: viewType,
			Series: []model.Series{{Name: "s1"}},
		}
	}
	cases := []struct {
		name string
		card CardBase
		ok   bool
	}{
		{"tags scatterPlot", card("tags", "userCount", "scatterPlot"), true},
		{"tags barChart", card("tags", "userCount", "barChart"), true},
		{"tags lineChart", card("tags", "userCount", "lineChart"), false},
		{"tags of sessions", card("tags", "sessionCount", "barChart"), false},
		{"features scatterPlot", card("features", "eventCount", "scatterPlot"), true},
		{"features barChart", card("features", "userCount", "barChart"), true},
		{"features lineChart", card("features", "userCount", "lineChart"), false},
		{"features of sessions", card("features", "sessionCount", "barChart"), false},
		{"timeseries scatterPlot", card("timeseries", "userCount", "scatterPlot"), false},
		{"timeseries barChart", card("timeseries", "userCount", "barChart"), true},
	}
	withValues := func(c CardBase, metricValue ...string) CardBase {
		c.MetricValue = metricValue
		return c
	}
	features := card("features", "userCount", "barChart")
	cases = append(cases, []struct {
		name string
		card CardBase
		ok   bool
	}{
		{"features kinds", withValues(features, "click", "location", "custom"), true},
		{"features unknown kind", withValues(features, "input"), false},
		{"features empty kind is ignored", withValues(features, "", "click"), true},
		{"features empty kind then unknown", withValues(features, "", "input"), false},
		{"timeseries keeps any metricValue", withValues(card("timeseries", "userCount", "barChart"), "", "input"), true},
	}...)
	for _, c := range cases {
		// the creation and the update embed the same CardBase
		if err := v.Struct(CardCreateRequest{CardBase: c.card}); (err == nil) != c.ok {
			t.Errorf("create %s: %v", c.name, err)
		}
		if err := v.Struct(CardUpdateRequest{CardBase: c.card}); (err == nil) != c.ok {
			t.Errorf("update %s: %v", c.name, err)
		}
	}
}
