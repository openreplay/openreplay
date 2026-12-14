package objectstorage

import (
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"openreplay/backend/pkg/metrics/common"
)

const (
	DirectionUpload   = "upload"
	DirectionDownload = "download"
)

type ObjectStorage interface {
	RecordRequest(operation, bucket, code string, duration time.Duration, retries int)
	RecordBytes(operation, bucket, direction string, size int64)
	IncreasePresignedURLs(operation, bucket string)
	List() []prometheus.Collector
}

type objectStorageImpl struct {
	requests  *prometheus.CounterVec
	duration  *prometheus.HistogramVec
	retries   *prometheus.CounterVec
	bytes     *prometheus.CounterVec
	presigned *prometheus.CounterVec
}

func New(serviceName string) ObjectStorage {
	labels := prometheus.Labels{"service": serviceName}
	return &objectStorageImpl{
		requests: prometheus.NewCounterVec(
			prometheus.CounterOpts{
				Name:        "objectstorage_requests_total",
				Help:        "Requests sent to the object storage, retries included in one request.",
				ConstLabels: labels,
			},
			[]string{"operation", "bucket", "code"},
		),
		duration: prometheus.NewHistogramVec(
			prometheus.HistogramOpts{
				Name:        "objectstorage_request_duration_seconds",
				Help:        "Object storage request duration, retries included.",
				Buckets:     common.DefaultDurationBuckets,
				ConstLabels: labels,
			},
			[]string{"operation"},
		),
		retries: prometheus.NewCounterVec(
			prometheus.CounterOpts{
				Name:        "objectstorage_retries_total",
				Help:        "Object storage request retries.",
				ConstLabels: labels,
			},
			[]string{"operation"},
		),
		bytes: prometheus.NewCounterVec(
			prometheus.CounterOpts{
				Name:        "objectstorage_bytes_total",
				Help:        "Bytes sent to and received from the object storage.",
				ConstLabels: labels,
			},
			[]string{"operation", "bucket", "direction"},
		),
		presigned: prometheus.NewCounterVec(
			prometheus.CounterOpts{
				Name:        "objectstorage_presigned_urls_total",
				Help:        "Presigned urls handed out; the requests they allow are made by clients.",
				ConstLabels: labels,
			},
			[]string{"operation", "bucket"},
		),
	}
}

func (o *objectStorageImpl) RecordRequest(operation, bucket, code string, duration time.Duration, retries int) {
	o.requests.WithLabelValues(operation, bucket, code).Inc()
	o.duration.WithLabelValues(operation).Observe(duration.Seconds())
	if retries > 0 {
		o.retries.WithLabelValues(operation).Add(float64(retries))
	}
}

func (o *objectStorageImpl) RecordBytes(operation, bucket, direction string, size int64) {
	o.bytes.WithLabelValues(operation, bucket, direction).Add(float64(size))
}

func (o *objectStorageImpl) IncreasePresignedURLs(operation, bucket string) {
	o.presigned.WithLabelValues(operation, bucket).Inc()
}

func (o *objectStorageImpl) List() []prometheus.Collector {
	return []prometheus.Collector{o.requests, o.duration, o.retries, o.bytes, o.presigned}
}
