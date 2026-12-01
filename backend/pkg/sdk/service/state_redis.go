package service

import (
	"time"

	"openreplay/backend/pkg/db/redis"
)

func newRedisState(client *redis.Client, ttl time.Duration) userState {
	return nil
}

func MarkUserDeleted(client *redis.Client, projectID uint32, userID string) error {
	return nil
}

func ForgetUser(client *redis.Client, projectID uint32, userID string) error {
	return nil
}
