package users

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"

	"openreplay/backend/pkg/analytics/events"
	"openreplay/backend/pkg/analytics/filters"
	"openreplay/backend/pkg/analytics/lexicon"
	"openreplay/backend/pkg/analytics/users/model"
	"openreplay/backend/pkg/db/redis"
	"openreplay/backend/pkg/logger"
	sdkstate "openreplay/backend/pkg/sdk/service"
)

type Users interface {
	GetByUserID(ctx context.Context, projID uint32, userId string) (*model.User, error)
	SearchUsers(ctx context.Context, projID uint32, req *model.SearchUsersRequest) (*model.SearchUsersResponse, error)
	UpdateUser(ctx context.Context, projID uint32, user *model.UserRequest) (*model.User, error)
	DeleteUser(ctx context.Context, projID uint32, userID string) error
	GetUserActivity(ctx context.Context, projID uint32, userID string, req *model.UserActivityRequest) (*model.UserActivityResponse, error)
	GetUserSessions(ctx context.Context, projID uint32, userID string, req *model.UserSessionsRequest) (*model.UserSessionsResponse, error)
}

type usersImpl struct {
	log    logger.Logger
	chConn driver.Conn
	redis  *redis.Client
}

func New(log logger.Logger, conn driver.Conn, redisClient *redis.Client) (Users, error) {
	return &usersImpl{
		log:    log,
		chConn: conn,
		redis:  redisClient,
	}, nil
}

func (u *usersImpl) insertUserBatch(ctx context.Context, projID uint32, user *model.User, isDeleted bool) error {
	query := `INSERT INTO product_analytics.users`
	batch, err := u.chConn.PrepareBatch(ctx, query)
	if err != nil {
		return fmt.Errorf("failed to prepare batch: %w", err)
	}

	propertiesValue := "{}"
	if user.Properties != nil {
		propJSON, err := filters.MarshalJSONProperties(user.Properties)
		if err != nil {
			return fmt.Errorf("failed to marshal properties: %w", err)
		}
		propertiesValue = propJSON
	}

	createdAt := time.Unix(0, user.CreatedAt*1000000)
	firstEventAt := time.Unix(0, user.FirstEventAt*1000000)
	lastSeen := time.Unix(0, user.LastSeen*1000000)

	deletedAt := time.Date(1970, 1, 1, 0, 0, 0, 0, time.UTC)
	deletedFlag := uint8(0)
	if isDeleted {
		deletedAt = time.Now()
		deletedFlag = uint8(1)
	}

	err = batch.Append(
		projID,
		user.UserID,
		user.Email,
		user.Name,
		user.FirstName,
		user.LastName,
		user.Phone,
		user.Avatar,
		createdAt,
		propertiesValue,
		user.GroupID1,
		user.GroupID2,
		user.GroupID3,
		user.GroupID4,
		user.GroupID5,
		user.GroupID6,
		user.SDKEdition,
		user.SDKVersion,
		user.CurrentUrl,
		user.InitialReferrer,
		user.ReferringDomain,
		user.InitialUtmSource,
		user.InitialUtmMedium,
		user.InitialUtmCampaign,
		user.Country,
		user.State,
		user.City,
		user.OrAPIEndpoint,
		user.Timezone,
		firstEventAt,
		lastSeen,
		deletedAt,
		deletedFlag,
		time.Now(),
	)
	if err != nil {
		return fmt.Errorf("failed to append to batch: %w", err)
	}

	err = batch.Send()
	if err != nil {
		return fmt.Errorf("failed to send batch: %w", err)
	}

	return nil
}

func (u *usersImpl) GetByUserID(ctx context.Context, projID uint32, userId string) (*model.User, error) {
	user, err := u.fetchUser(ctx, projID, userId)
	if err != nil {
		return nil, err
	}
	user.SanitizeForHTML()
	return user.ToUser(), nil
}

func (u *usersImpl) fetchUser(ctx context.Context, projID uint32, userId string) (*model.UserRequest, error) {
	query := `
		WITH latest_user AS (
			SELECT *
			FROM product_analytics.users
			WHERE project_id = @projectId AND "$user_id" = @userId
			ORDER BY _timestamp DESC
			LIMIT 1
		)
		SELECT
			project_id, "$user_id", "$email", "$name", "$first_name", "$last_name", "$phone", "$avatar",
			"$created_at", toString(properties) AS properties, group_id1, group_id2, group_id3, group_id4, group_id5, group_id6,
			"$sdk_edition", "$sdk_version", "$current_url", "$initial_referrer", "$referring_domain",
			initial_utm_source, initial_utm_medium, initial_utm_campaign, "$country", "$state", "$city",
			"$or_api_endpoint", "$timezone", "$first_event_at", "$last_seen",
			(SELECT arraySort(groupUniqArray(distinct_id))
			 FROM product_analytics.users_distinct_id
			 WHERE project_id = @projectId AND "$user_id" = @userId AND NOT _is_deleted) AS distinct_ids
		FROM latest_user
		WHERE NOT _is_deleted`

	row := u.chConn.QueryRow(ctx, query,
		clickhouse.Named("projectId", projID),
		clickhouse.Named("userId", userId))

	user := &model.UserRequest{}
	var createdAt, firstEventAt, lastSeen time.Time
	err := row.Scan(
		&user.ProjectID, &user.UserID, &user.Email, &user.Name, &user.FirstName, &user.LastName,
		&user.Phone, &user.Avatar, &createdAt, &user.PropertiesRaw, &user.GroupID1, &user.GroupID2,
		&user.GroupID3, &user.GroupID4, &user.GroupID5, &user.GroupID6, &user.SDKEdition, &user.SDKVersion,
		&user.CurrentUrl, &user.InitialReferrer, &user.ReferringDomain, &user.InitialUtmSource,
		&user.InitialUtmMedium, &user.InitialUtmCampaign, &user.Country, &user.State, &user.City,
		&user.OrAPIEndpoint, &user.Timezone, &firstEventAt, &lastSeen, &user.DistinctIDs,
	)

	user.CreatedAt = filters.ConvertTimeToMillis(createdAt)
	user.FirstEventAt = filters.ConvertTimeToMillis(firstEventAt)
	user.LastSeen = filters.ConvertTimeToMillis(lastSeen)
	if err != nil {
		u.log.Error(ctx, "failed to get user by ID: %v", err)
		return nil, fmt.Errorf("failed to get user by ID: %w", err)
	}

	if err := user.UnmarshalProperties(); err != nil {
		u.log.Error(ctx, "failed to unmarshal properties: %v", err)
		return nil, fmt.Errorf("failed to unmarshal properties: %w", err)
	}

	return user, nil
}

func (u *usersImpl) SearchUsers(ctx context.Context, projID uint32, req *model.SearchUsersRequest) (*model.SearchUsersResponse, error) {
	if req.Limit == 0 {
		req.Limit = filters.DefaultLimit
	}
	if req.Page == 0 {
		req.Page = filters.DefaultPage
	}

	offset := filters.CalculateOffset(req.Page, req.Limit)
	columnsStr := filters.ConvertColumnsToStrings(req.Columns)

	qp := filters.NewParams()
	whereClause := u.buildSearchQueryParams(projID, req, qp)
	selectColumns := BuildSelectColumns("", columnsStr)
	sortBy := filters.ValidateSortColumnGeneric(string(req.SortBy), model.ColumnMapping, `"$user_id"`)
	sortOrder := filters.ValidateSortOrder(string(req.SortOrder))

	eventJoinClause, hasEventFilters := BuildEventJoinQuery("latest_users.", req.Filters, projID, req.StartDate, req.EndDate, qp)

	// Deletion appends a tombstone row, so the deleted filter must apply to the
	// latest row per user, not before picking it: latest_rows keeps tombstones,
	// latest_users then drops deleted users (same semantics as GetByUserID).
	var query string
	if hasEventFilters {
		query = fmt.Sprintf(`
			WITH latest_rows AS (
				SELECT %s, _is_deleted
				FROM product_analytics.users
				WHERE %s
				ORDER BY _timestamp DESC
				LIMIT 1 BY project_id, "$user_id"
			),
			latest_users AS (
				SELECT * EXCEPT (_is_deleted)
				FROM latest_rows
				WHERE NOT _is_deleted
			)
			SELECT COUNT(*) OVER() as total_count, latest_users.*
			FROM latest_users%s
			ORDER BY %s %s
			LIMIT @limit OFFSET @offset`,
			strings.Join(selectColumns, ", "), whereClause, eventJoinClause, sortBy, strings.ToUpper(string(sortOrder)))
	} else {
		query = fmt.Sprintf(`
			WITH latest_rows AS (
				SELECT %s, _is_deleted
				FROM product_analytics.users
				WHERE %s
				ORDER BY _timestamp DESC
				LIMIT 1 BY project_id, "$user_id"
			),
			latest_users AS (
				SELECT * EXCEPT (_is_deleted)
				FROM latest_rows
				WHERE NOT _is_deleted
			)
			SELECT COUNT(*) OVER() as total_count, latest_users.*
			FROM latest_users
			ORDER BY %s %s
			LIMIT @limit OFFSET @offset`,
			strings.Join(selectColumns, ", "), whereClause, sortBy, strings.ToUpper(string(sortOrder)))
	}

	qp.Set("limit", req.Limit)
	qp.Set("offset", offset)

	rows, err := u.chConn.Query(ctx, query, qp.Args()...)
	if err != nil {
		u.log.Error(ctx, "failed to query users: %v", err)
		return nil, fmt.Errorf("failed to query users: %w", err)
	}
	defer rows.Close()

	var total uint64
	users := []map[string]interface{}{}
	for rows.Next() {
		user := model.UserRequest{}
		scanDest := u.getScanDestinations(&user, columnsStr)

		scanPtrs := append([]interface{}{&total}, scanDest...)
		if err := rows.Scan(scanPtrs...); err != nil {
			u.log.Error(ctx, "failed to scan user row: %v", err)
			return nil, fmt.Errorf("failed to scan user row: %w", err)
		}

		user.ConvertTimeFields()

		if err := user.UnmarshalProperties(); err != nil {
			u.log.Error(ctx, "failed to unmarshal properties: %v", err)
			continue
		}

		user.SanitizeForHTML()

		users = append(users, user.ToMap(columnsStr))
	}

	if err := rows.Err(); err != nil {
		u.log.Error(ctx, "error iterating user rows: %v", err)
		return nil, fmt.Errorf("error iterating user rows: %w", err)
	}

	return &model.SearchUsersResponse{
		Total: total,
		Users: users,
	}, nil
}

func (u *usersImpl) buildSearchQueryParams(projID uint32, req *model.SearchUsersRequest, qp *filters.Params) string {
	baseConditions := []string{"project_id = " + qp.Add(projID)}

	if req.Query != "" {
		pattern := qp.Add("%" + filters.EscapeLikePattern(req.Query) + "%")
		queryCondition := fmt.Sprintf(`("%s" ILIKE %s OR "%s" ILIKE %s OR "%s" ILIKE %s)`,
			string(filters.UserColumnUserID), pattern,
			string(filters.UserColumnEmail), pattern,
			string(filters.UserColumnName), pattern)
		baseConditions = append(baseConditions, queryCondition)
	}

	nonEventFilters := filters.ExtractNonEventFilters(req.Filters)
	filterConditions := filters.BuildSimpleFilterQuery("", nonEventFilters, model.ColumnMapping, "properties", qp)

	return filters.BuildWhereClause(baseConditions, filterConditions)
}

func (u *usersImpl) getScanDestinations(user *model.UserRequest, requestedCols []string) []interface{} {
	baseDest := []interface{}{&user.ProjectID}
	for _, col := range model.BaseUserColumns {
		if ptr := model.GetFieldPointer(user, string(col)); ptr != nil {
			baseDest = append(baseDest, ptr)
		}
	}

	if len(requestedCols) == 0 {
		return baseDest
	}

	baseColumnSet := model.GetBaseColumnStringSet()

	for _, col := range requestedCols {
		if baseColumnSet[col] {
			continue
		}
		if ptr := model.GetFieldPointer(user, col); ptr != nil {
			baseDest = append(baseDest, ptr)
		} else {
			var dummy string
			baseDest = append(baseDest, &dummy)
		}
	}

	return baseDest
}

func (u *usersImpl) UpdateUser(ctx context.Context, projID uint32, user *model.UserRequest) (*model.User, error) {
	if user.UserID == "" {
		return nil, errors.New("user_id is required")
	}

	existing, err := u.fetchUser(ctx, projID, user.UserID)
	if err != nil {
		u.log.Error(ctx, "user not found: %v", err)
		return nil, fmt.Errorf("user not found: %w", err)
	}
	existingUser := existing.ToUser()

	updatedUser := &model.User{
		UserID:             existingUser.UserID,
		Email:              existingUser.Email,
		Name:               existingUser.Name,
		FirstName:          existingUser.FirstName,
		LastName:           existingUser.LastName,
		Phone:              existingUser.Phone,
		Avatar:             existingUser.Avatar,
		CreatedAt:          existingUser.CreatedAt,
		Properties:         existingUser.Properties,
		DistinctIDs:        existingUser.DistinctIDs,
		GroupID1:           existingUser.GroupID1,
		GroupID2:           existingUser.GroupID2,
		GroupID3:           existingUser.GroupID3,
		GroupID4:           existingUser.GroupID4,
		GroupID5:           existingUser.GroupID5,
		GroupID6:           existingUser.GroupID6,
		SDKEdition:         existingUser.SDKEdition,
		SDKVersion:         existingUser.SDKVersion,
		CurrentUrl:         existingUser.CurrentUrl,
		InitialReferrer:    existingUser.InitialReferrer,
		ReferringDomain:    existingUser.ReferringDomain,
		InitialUtmSource:   existingUser.InitialUtmSource,
		InitialUtmMedium:   existingUser.InitialUtmMedium,
		InitialUtmCampaign: existingUser.InitialUtmCampaign,
		Country:            existingUser.Country,
		State:              existingUser.State,
		City:               existingUser.City,
		OrAPIEndpoint:      existingUser.OrAPIEndpoint,
		Timezone:           existingUser.Timezone,
		FirstEventAt:       existingUser.FirstEventAt,
		LastSeen:           existingUser.LastSeen,
	}

	if user.Email != "" {
		updatedUser.Email = user.Email
	}
	if user.Name != "" {
		updatedUser.Name = user.Name
	}
	if user.FirstName != "" {
		updatedUser.FirstName = user.FirstName
	}
	if user.LastName != "" {
		updatedUser.LastName = user.LastName
	}
	if user.Phone != "" {
		updatedUser.Phone = user.Phone
	}
	if user.Avatar != "" {
		updatedUser.Avatar = user.Avatar
	}
	if user.Properties != nil {
		updatedUser.Properties = user.Properties
	}
	if len(user.GroupID1) > 0 {
		updatedUser.GroupID1 = user.GroupID1
	}
	if len(user.GroupID2) > 0 {
		updatedUser.GroupID2 = user.GroupID2
	}
	if len(user.GroupID3) > 0 {
		updatedUser.GroupID3 = user.GroupID3
	}
	if len(user.GroupID4) > 0 {
		updatedUser.GroupID4 = user.GroupID4
	}
	if len(user.GroupID5) > 0 {
		updatedUser.GroupID5 = user.GroupID5
	}
	if len(user.GroupID6) > 0 {
		updatedUser.GroupID6 = user.GroupID6
	}
	if user.Country != "" {
		updatedUser.Country = user.Country
	}
	if user.State != "" {
		updatedUser.State = user.State
	}
	if user.City != "" {
		updatedUser.City = user.City
	}
	if user.Timezone != 0 {
		updatedUser.Timezone = user.Timezone
	}

	err = u.insertUserBatch(ctx, projID, updatedUser, false)
	if err != nil {
		u.log.Error(ctx, "failed to insert user batch: %v", err)
		return nil, err
	}
	if err := sdkstate.ForgetUser(u.redis, projID, updatedUser.UserID); err != nil {
		u.log.Warn(ctx, "can't drop user %s from ingest state: %v", updatedUser.UserID, err)
	}

	return u.GetByUserID(ctx, projID, updatedUser.UserID)
}

func (u *usersImpl) DeleteUser(ctx context.Context, projID uint32, userID string) error {
	if userID == "" {
		return errors.New("user_id is required")
	}

	existingUser, err := u.fetchUser(ctx, projID, userID)
	if err != nil {
		u.log.Error(ctx, "user not found: %v", err)
		return fmt.Errorf("user not found: %w", err)
	}

	if err := sdkstate.MarkUserDeleted(u.redis, projID, userID); err != nil {
		u.log.Warn(ctx, "can't mark user %s deleted in ingest state: %v", userID, err)
	}
	err = u.insertUserBatch(ctx, projID, existingUser.ToUser(), true)
	if err != nil {
		u.log.Error(ctx, "failed to delete user: %v", err)
		return err
	}

	return nil
}

func (u *usersImpl) GetUserActivity(ctx context.Context, projID uint32, userID string, req *model.UserActivityRequest) (*model.UserActivityResponse, error) {
	if userID == "" {
		return nil, errors.New("user_id is required")
	}

	if req.Limit == 0 {
		req.Limit = filters.DefaultLimit
	}
	if req.Page == 0 {
		req.Page = filters.DefaultPage
	}

	offset := filters.CalculateOffset(req.Page, req.Limit)

	sortBy := req.SortBy
	if sortBy == "" {
		sortBy = "created_at"
	}

	if sortBy == "$event_name" {
		sortBy = `"$event_name"`
	} else {
		sortBy = "created_at"
	}

	sortOrder := filters.ValidateSortOrder(string(req.SortOrder))

	startTime := filters.ConvertMillisToTime(req.StartDate)
	endTime := filters.ConvertMillisToTime(req.EndDate)

	qp := filters.NewParams()
	qp.Set("projectId", projID)
	qp.Set("userId", userID)
	qp.Set("startDate", startTime)
	qp.Set("endDate", endTime)
	qp.Set("limit", req.Limit)
	qp.Set("offset", offset)

	baseConditions := []string{
		"e.project_id = @projectId",
		`e."$user_id" = @userId`,
		"e.created_at >= @startDate",
		"e.created_at <= @endDate",
		`e."$event_name" != 'TAG_TRIGGER'`,
		`NOT (e."$event_name" = 'SCROLL' AND e."$auto_captured")`,
	}

	if len(req.HideEvents) > 0 {
		placeholders := make([]string, len(req.HideEvents))
		for i := range req.HideEvents {
			placeholders[i] = qp.Add(req.HideEvents[i])
		}
		baseConditions = append(baseConditions, fmt.Sprintf(`e."$event_name" NOT IN (%s)`, strings.Join(placeholders, ", ")))
	}

	filterConditions, _ := events.BuildEventSearchQuery("e", req.Filters, []lexicon.HiddenProperty{}, qp)
	whereClause := filters.BuildWhereClause(baseConditions, filterConditions)

	query := fmt.Sprintf(`
		SELECT COUNT(*) OVER() as total_count,
			e.event_id,
			e."$event_name",
			e.created_at,
			e."$auto_captured"
		FROM product_analytics.events AS e
		WHERE %s
		ORDER BY e.%s %s
		LIMIT @limit OFFSET @offset`,
		whereClause, sortBy, strings.ToUpper(string(sortOrder)))

	rows, err := u.chConn.Query(ctx, query, qp.Args()...)
	if err != nil {
		u.log.Error(ctx, "failed to query user activity: %v", err)
		return nil, fmt.Errorf("failed to query user activity: %w", err)
	}
	defer rows.Close()

	var total uint64
	var events []model.UserEvent
	for rows.Next() {
		event := model.UserEvent{}
		var createdAt time.Time

		if err := rows.Scan(
			&total,
			&event.EventID,
			&event.EventName,
			&createdAt,
			&event.AutoCaptured,
		); err != nil {
			u.log.Error(ctx, "failed to scan event row: %v", err)
			return nil, fmt.Errorf("failed to scan event row: %w", err)
		}

		event.CreatedAt = filters.ConvertTimeToMillis(createdAt)
		event.SanitizeForHTML()
		events = append(events, event)
	}

	if err := rows.Err(); err != nil {
		u.log.Error(ctx, "error iterating event rows: %v", err)
		return nil, fmt.Errorf("error iterating event rows: %w", err)
	}

	return &model.UserActivityResponse{
		Total:  total,
		Events: events,
	}, nil
}

func (u *usersImpl) GetUserSessions(ctx context.Context, projID uint32, userID string, req *model.UserSessionsRequest) (*model.UserSessionsResponse, error) {
	if userID == "" {
		return nil, errors.New("user_id is required")
	}

	if req.Limit == 0 {
		req.Limit = filters.DefaultLimit
	}
	if req.Page == 0 {
		req.Page = filters.DefaultPage
	}

	offset := filters.CalculateOffset(req.Page, req.Limit)
	sortOrder := filters.ValidateSortOrder(string(req.SortOrder))

	startTime := filters.ConvertMillisToTime(req.StartDate)
	endTime := filters.ConvertMillisToTime(req.EndDate)

	query := fmt.Sprintf(`
		SELECT COUNT(*) OVER() as total_count,
			e.session_id,
			count(*) AS events_count,
			min(e.created_at) AS start_ts,
			max(e.created_at) AS end_ts
		FROM product_analytics.events AS e
		WHERE e.project_id = @projectId
			AND e."$user_id" = @userId
			AND e.created_at >= @startDate
			AND e.created_at <= @endDate
		GROUP BY e.session_id
		ORDER BY start_ts %s
		LIMIT @limit OFFSET @offset`,
		strings.ToUpper(string(sortOrder)))

	rows, err := u.chConn.Query(ctx, query,
		clickhouse.Named("projectId", projID),
		clickhouse.Named("userId", userID),
		clickhouse.Named("startDate", startTime),
		clickhouse.Named("endDate", endTime),
		clickhouse.Named("limit", req.Limit),
		clickhouse.Named("offset", offset))
	if err != nil {
		u.log.Error(ctx, "failed to query user sessions: %v", err)
		return nil, fmt.Errorf("failed to query user sessions: %w", err)
	}
	defer rows.Close()

	var total uint64
	var sessions []model.UserSession
	for rows.Next() {
		s := model.UserSession{}
		var startTs, endTs time.Time

		if err := rows.Scan(&total, &s.SessionID, &s.EventsCount, &startTs, &endTs); err != nil {
			u.log.Error(ctx, "failed to scan session row: %v", err)
			return nil, fmt.Errorf("failed to scan session row: %w", err)
		}

		s.StartTs = filters.ConvertTimeToMillis(startTs)
		s.EndTs = filters.ConvertTimeToMillis(endTs)
		sessions = append(sessions, s)
	}

	if err := rows.Err(); err != nil {
		u.log.Error(ctx, "error iterating session rows: %v", err)
		return nil, fmt.Errorf("error iterating session rows: %w", err)
	}

	return &model.UserSessionsResponse{
		Total:    total,
		Sessions: sessions,
	}, nil
}
