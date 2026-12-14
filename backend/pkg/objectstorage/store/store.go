package store

import (
	"errors"
	objConfig "openreplay/backend/internal/config/objectstorage"
	objMetrics "openreplay/backend/pkg/metrics/objectstorage"
	"openreplay/backend/pkg/objectstorage"
	"openreplay/backend/pkg/objectstorage/s3"
)

func NewStore(cfg *objConfig.ObjectsConfig, metrics objMetrics.ObjectStorage) (objectstorage.ObjectStorage, error) {
	if cfg == nil {
		return nil, errors.New("object storage config is empty")
	}
	return s3.NewS3(cfg, metrics)
}
