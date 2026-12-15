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

type enderImpl struct{}

func New(serviceName string) Ender { return &enderImpl{} }

func (e *enderImpl) List() []prometheus.Collector                      { return []prometheus.Collector{} }
func (e *enderImpl) IncreaseActiveSessions()                           {}
func (e *enderImpl) DecreaseActiveSessions()                           {}
func (e *enderImpl) IncreaseTotalSessions()                            {}
func (e *enderImpl) IncreaseSessionEnds(outcome string, count float64) {}
func (e *enderImpl) IncreaseEndErrors(stage string, count float64)     {}
func (e *enderImpl) IncreaseRebalanceEvictions(count float64)          {}
func (e *enderImpl) SetPendingSessionEnds(state string, count float64) {}
func (e *enderImpl) SetSecondsSinceCommit(seconds float64)             {}
