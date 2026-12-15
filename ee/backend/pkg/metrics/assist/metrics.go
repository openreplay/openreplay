package assist

import (
	"github.com/prometheus/client_golang/prometheus"
)

type Assist interface {
	RecordOnlineSessions(count float64)
	RecordNodes(count float64)
	List() []prometheus.Collector
}

type assistImpl struct {
	onlineSessions prometheus.Gauge
	nodes          prometheus.Gauge
}

func New(serviceName string) Assist {
	return &assistImpl{
		onlineSessions: newOnlineSessions(serviceName),
		nodes:          newNodes(serviceName),
	}
}

func (a *assistImpl) List() []prometheus.Collector {
	return []prometheus.Collector{
		a.onlineSessions,
		a.nodes,
	}
}

func newOnlineSessions(serviceName string) prometheus.Gauge {
	return prometheus.NewGauge(
		prometheus.GaugeOpts{
			Namespace: serviceName,
			Name:      "online_sessions",
			Help:      "A gauge displaying the number of live assist sessions, derived cluster-wide from the Redis online-session keys (matches what the API shows).",
		},
	)
}

func (a *assistImpl) RecordOnlineSessions(count float64) {
	a.onlineSessions.Set(count)
}

func newNodes(serviceName string) prometheus.Gauge {
	return prometheus.NewGauge(
		prometheus.GaugeOpts{
			Namespace: serviceName,
			Name:      "nodes",
			Help:      "A gauge displaying the number of live assist WebSocket nodes reporting into Redis (assist:nodes:*).",
		},
	)
}

func (a *assistImpl) RecordNodes(count float64) {
	a.nodes.Set(count)
}
