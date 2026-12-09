package assist

import (
	"github.com/prometheus/client_golang/prometheus"
)

type Assist interface {
	RecordOnlineSessions(count float64)
	RecordNodes(count float64)
	List() []prometheus.Collector
}

type assistImpl struct{}

func New(serviceName string) Assist { return &assistImpl{} }

func (a *assistImpl) List() []prometheus.Collector       { return []prometheus.Collector{} }
func (a *assistImpl) RecordOnlineSessions(count float64) {}
func (a *assistImpl) RecordNodes(count float64)          {}
