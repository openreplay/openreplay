package objectstorage

import (
	"time"

	"github.com/prometheus/client_golang/prometheus"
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

type objectStorageImpl struct{}

func New(serviceName string) ObjectStorage { return &objectStorageImpl{} }

func (o *objectStorageImpl) List() []prometheus.Collector { return []prometheus.Collector{} }
func (o *objectStorageImpl) RecordRequest(operation, bucket, code string, duration time.Duration, retries int) {
}
func (o *objectStorageImpl) RecordBytes(operation, bucket, direction string, size int64) {}
func (o *objectStorageImpl) IncreasePresignedURLs(operation, bucket string)              {}
