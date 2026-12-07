package charts

import (
	"context"
	"fmt"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/go-playground/validator/v10"

	"openreplay/backend/pkg/analytics/lexicon"
	"openreplay/backend/pkg/analytics/model"
	chdb "openreplay/backend/pkg/db/clickhouse"
	"openreplay/backend/pkg/logger"
)

type Charts interface {
	GetData(ctx context.Context, projectId int, userId uint64, req *model.MetricPayload) (interface{}, error)
}

var validate = validator.New()

type chartsImpl struct {
	chConn        driver.Conn
	chSessionConn chdb.SessionFactory
	Logger        logger.Logger
	filterRefs    []lexicon.FilterRef
	tags          FeatureTags
}

func New(logger logger.Logger, chConn driver.Conn, chSessionConn chdb.SessionFactory, segments lexicon.Segments, tags FeatureTags) (Charts, error) {
	return &chartsImpl{
		chConn:        chConn,
		chSessionConn: chSessionConn,
		Logger:        logger,
		tags:          tags,
		filterRefs: []lexicon.FilterRef{
			lexicon.NewSegmentFilterRef(segments),
		},
	}, nil
}

func (s *chartsImpl) GetData(ctx context.Context, projectId int, userID uint64, req *model.MetricPayload) (interface{}, error) {
	if req == nil {
		return nil, fmt.Errorf("request is empty")
	}

	if err := lexicon.ResolveMetricPayload(ctx, s.filterRefs, uint32(projectId), req); err != nil {
		return nil, err
	}

	payload := &Payload{
		ProjectId:     projectId,
		UserId:        userID,
		MetricPayload: req,
	}
	var err error
	if err = validate.Struct(payload); err != nil {
		s.Logger.Error(ctx, "Error validating payload: %v", err)
		return nil, fmt.Errorf("error validating payload: %v", err)
	}
	qb, err := NewQueryBuilder(s.Logger, payload, s.chSessionConn)
	if err != nil {
		s.Logger.Error(ctx, "Error creating query builder: %v", err)
		return nil, fmt.Errorf("error creating query builder: %v", err)
	}

	if features, ok := qb.(*FeaturesQueryBuilder); ok {
		// the tags and their names are stored in Postgres
		features.Tags = s.tags
	}

	if len(payload.MetricPayload.Series) == 0 {
		s.Logger.Error(ctx, "Series is empty")
		return "", fmt.Errorf("series empty")
	}
	resp, err := qb.Execute(ctx, payload, s.chConn)
	if err != nil {
		s.Logger.Error(ctx, "Error executing query: %v", err)
		return nil, fmt.Errorf("error executing query: %v", err)
	}
	s.Logger.Info(ctx, "Query executed successfully")
	return map[string]interface{}{"data": resp}, nil
}
