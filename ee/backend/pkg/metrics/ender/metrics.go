package ender

import "github.com/prometheus/client_golang/prometheus"

const (
	EndNew              = "new"
	EndUpdated          = "updated"
	EndRetried          = "retried"
	EndDuplicate        = "duplicate"
	EndShorter          = "shorter"
	EndNotFound         = "not_found"
	EndFailed           = "failed"
	EndNegative         = "negative"
	StageLoad           = "load"
	StageUpdate         = "update"
	StageProduce        = "produce"
	StageDeliver        = "deliver"
	StageDeliverTimeout = "deliver_timeout"
	StageProduceCanvas  = "produce_canvas"
	PendingInFlight     = "in_flight"
	PendingRetrying     = "retrying"
	PendingReleased     = "released"
)

type Ender interface {
	IncreaseActiveSessions()
	DecreaseActiveSessions()
	IncreaseTotalSessions()
	IncreaseSessionEnds(outcome string, count float64)
	IncreaseEndErrors(stage string, count float64)
	IncreaseRebalanceEvictions(count float64)
	SetPendingSessionEnds(state string, count float64)
	SetSecondsSinceCommit(seconds float64)
	List() []prometheus.Collector
}

type enderImpl struct {
	activeSessions     prometheus.Gauge
	totalSessions      prometheus.Counter
	sessionEnds        *prometheus.CounterVec
	endErrors          *prometheus.CounterVec
	rebalanceEvictions prometheus.Counter
	pendingEnds        *prometheus.GaugeVec
	sinceCommit        prometheus.Gauge
}

func New(serviceName string) Ender {
	return &enderImpl{
		activeSessions:     newActiveSessions(serviceName),
		totalSessions:      newTotalSessions(serviceName),
		sessionEnds:        newSessionEnds(serviceName),
		endErrors:          newEndErrors(serviceName),
		rebalanceEvictions: newRebalanceEvictions(serviceName),
		pendingEnds:        newPendingEnds(serviceName),
		sinceCommit:        newSinceCommit(serviceName),
	}
}

func (e *enderImpl) List() []prometheus.Collector {
	return []prometheus.Collector{
		e.activeSessions,
		e.totalSessions,
		e.sessionEnds,
		e.endErrors,
		e.rebalanceEvictions,
		e.pendingEnds,
		e.sinceCommit,
	}
}

func newActiveSessions(serviceName string) prometheus.Gauge {
	return prometheus.NewGauge(
		prometheus.GaugeOpts{
			Namespace: serviceName,
			Name:      "sessions_active",
			Help:      "A gauge displaying the number of active (live) sessions.",
		},
	)
}

func (e *enderImpl) IncreaseActiveSessions() {
	e.activeSessions.Inc()
}

func (e *enderImpl) DecreaseActiveSessions() {
	e.activeSessions.Dec()
}

func newTotalSessions(serviceName string) prometheus.Counter {
	return prometheus.NewCounter(
		prometheus.CounterOpts{
			Namespace: serviceName,
			Name:      "sessions_total",
			Help:      "A counter displaying the number of sessions registered by the ender (first message seen).",
		},
	)
}

func (e *enderImpl) IncreaseTotalSessions() {
	e.totalSessions.Inc()
}

func newSessionEnds(serviceName string) *prometheus.CounterVec {
	return prometheus.NewCounterVec(
		prometheus.CounterOpts{
			Namespace: serviceName,
			Name:      "session_ends_total",
			Help:      "A counter displaying finalised ended-session candidates by outcome (new/updated/retried/duplicate/shorter/not_found/failed/negative).",
		},
		[]string{"outcome"},
	)
}

func (e *enderImpl) IncreaseSessionEnds(outcome string, count float64) {
	if count == 0 {
		return
	}
	e.sessionEnds.WithLabelValues(outcome).Add(count)
}

func newEndErrors(serviceName string) *prometheus.CounterVec {
	return prometheus.NewCounterVec(
		prometheus.CounterOpts{
			Namespace: serviceName,
			Name:      "session_end_errors_total",
			Help:      "A counter displaying failures while finalising ended sessions by stage (load/update/produce/deliver are retried, produce_canvas is not).",
		},
		[]string{"stage"},
	)
}

func (e *enderImpl) IncreaseEndErrors(stage string, count float64) {
	if count == 0 {
		return
	}
	e.endErrors.WithLabelValues(stage).Add(count)
}

func newRebalanceEvictions(serviceName string) prometheus.Counter {
	return prometheus.NewCounter(
		prometheus.CounterOpts{
			Namespace: serviceName,
			Name:      "rebalance_evicted_sessions_total",
			Help:      "A counter displaying tracked sessions dropped from memory because their partition was revoked on rebalance.",
		},
	)
}

func (e *enderImpl) IncreaseRebalanceEvictions(count float64) {
	if count == 0 {
		return
	}
	e.rebalanceEvictions.Add(count)
}

func newPendingEnds(serviceName string) *prometheus.GaugeVec {
	return prometheus.NewGaugeVec(
		prometheus.GaugeOpts{
			Namespace: serviceName,
			Name:      "session_ends_pending",
			Help:      "A gauge displaying sessionEnds not confirmed yet by state: in_flight (waiting for a delivery report) and retrying hold offsets from being committed; released are still retried but no longer hold offsets.",
		},
		[]string{"state"},
	)
}

func (e *enderImpl) SetPendingSessionEnds(state string, count float64) {
	e.pendingEnds.WithLabelValues(state).Set(count)
}

func newSinceCommit(serviceName string) prometheus.Gauge {
	return prometheus.NewGauge(
		prometheus.GaugeOpts{
			Namespace: serviceName,
			Name:      "seconds_since_last_commit",
			Help:      "A gauge displaying seconds since the consumer offsets were last committed.",
		},
	)
}

func (e *enderImpl) SetSecondsSinceCommit(seconds float64) {
	e.sinceCommit.Set(seconds)
}
