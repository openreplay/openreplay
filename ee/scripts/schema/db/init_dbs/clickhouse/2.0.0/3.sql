SELECT throwIf((SELECT openreplay_version()) != 'v2.0.0-ee', 'Current version does not match v2.0.0-ee') AS check;
SELECT throwIf((SELECT openreplay_migration_state()) != 2, 'Previous step is not done') AS check;


-- OTEL:
CREATE DATABASE IF NOT EXISTS otel;

CREATE TABLE IF NOT EXISTS otel.logs
(
    Timestamp              DateTime64(9) CODEC (Delta(8), ZSTD(1)),
    TraceId                String CODEC (ZSTD(1)),
    SpanId                 String CODEC (ZSTD(1)),
    TraceFlags             UInt8,
    SeverityText           LowCardinality(String) MATERIALIZED CASE
                                                                   WHEN SeverityNumber BETWEEN 1 AND 4 THEN 'trace'
                                                                   WHEN SeverityNumber BETWEEN 5 AND 8 THEN 'debug'
                                                                   WHEN SeverityNumber BETWEEN 9 AND 12 THEN 'info'
                                                                   WHEN SeverityNumber BETWEEN 13 AND 16 THEN 'warn'
                                                                   WHEN SeverityNumber BETWEEN 17 AND 20 THEN 'error'
                                                                   WHEN SeverityNumber BETWEEN 21 AND 24 THEN 'fatal'
                                                                   ELSE '' END CODEC (ZSTD(1)),
    SeverityNumber         UInt8,
    ServiceName            LowCardinality(String) CODEC (ZSTD(1)),
    Body                   String CODEC (ZSTD(1)),
    ResourceSchemaUrl      LowCardinality(String) CODEC (ZSTD(1)),
    ResourceAttributes     Map(LowCardinality(String), String) CODEC (ZSTD(1)),
    ScopeSchemaUrl         LowCardinality(String) CODEC (ZSTD(1)),
    ScopeName              String CODEC (ZSTD(1)),
    ScopeVersion           LowCardinality(String) CODEC (ZSTD(1)),
    ScopeAttributes        Map(LowCardinality(String), String) CODEC (ZSTD(1)),
    LogAttributes          Map(LowCardinality(String), String) CODEC (ZSTD(1)),
    EventName              String CODEC (ZSTD(1)),
    ProjectId              UInt32 MATERIALIZED toUInt32OrZero(LogAttributes['openreplay.project_id']),
    TenantId               UInt32 MATERIALIZED toUInt32OrZero(LogAttributes['openreplay.tenant_id']),
    _retention_days        UInt16 MATERIALIZED toUInt16OrZero(LogAttributes['openreplay.retention_days']),
    `__otel_materialized_k8s.cluster.name` LowCardinality(String) MATERIALIZED ResourceAttributes['k8s.cluster.name'] CODEC (ZSTD(1)),
    `__otel_materialized_k8s.container.name` LowCardinality(String) MATERIALIZED ResourceAttributes['k8s.container.name'] CODEC (ZSTD(1)),
    `__otel_materialized_k8s.deployment.name` LowCardinality(String) MATERIALIZED ResourceAttributes['k8s.deployment.name'] CODEC (ZSTD(1)),
    `__otel_materialized_k8s.namespace.name` LowCardinality(String) MATERIALIZED ResourceAttributes['k8s.namespace.name'] CODEC (ZSTD(1)),
    `__otel_materialized_k8s.node.name` LowCardinality(String) MATERIALIZED ResourceAttributes['k8s.node.name'] CODEC (ZSTD(1)),
    `__otel_materialized_k8s.pod.name` LowCardinality(String) MATERIALIZED ResourceAttributes['k8s.pod.name'] CODEC (ZSTD(1)),
    `__otel_materialized_k8s.pod.uid` LowCardinality(String) MATERIALIZED ResourceAttributes['k8s.pod.uid'] CODEC (ZSTD(1)),
    `__otel_materialized_deployment.environment.name` LowCardinality(String) MATERIALIZED ResourceAttributes['deployment.environment.name'] CODEC (ZSTD(1)),
    ResourceAttributeItems Array(String) ALIAS arrayMap((arr) -> concat(arr.1, '=', arr.2),
                                                        ResourceAttributes::Array(Tuple(String, String))),
    ScopeAttributeItems    Array(String) ALIAS arrayMap((arr) -> concat(arr.1, '=', arr.2),
                                                        ScopeAttributes::Array(Tuple(String, String))),
    LogAttributeItems      Array(String) ALIAS arrayMap((arr) -> concat(arr.1, '=', arr.2),
                                                        LogAttributes::Array(Tuple(String, String))),
    SessionId              UInt64,
    _timestamp             DateTime DEFAULT now(),
    INDEX idx_trace_id TraceId TYPE text(tokenizer = 'array'),
    INDEX idx_res_attr_key mapKeys(ResourceAttributes) TYPE text(tokenizer = 'array'),
    INDEX idx_res_attr_kv ResourceAttributes TYPE text(tokenizer = 'keyValuePairs'),
    INDEX idx_scope_attr_key mapKeys(ScopeAttributes) TYPE text(tokenizer = 'array'),
    INDEX idx_scope_attr_kv ScopeAttributes TYPE text(tokenizer = 'keyValuePairs'),
    INDEX idx_log_attr_key mapKeys(LogAttributes) TYPE text(tokenizer = 'array'),
    INDEX idx_log_attr_kv LogAttributes TYPE text(tokenizer = 'keyValuePairs'),
    INDEX idx_lower_body lower(Body) TYPE text(tokenizer = 'splitByNonAlpha')
) ENGINE = MergeTree
      PARTITION BY (toDate(Timestamp), _retention_days)
      ORDER BY (ProjectId, toStartOfFiveMinutes(Timestamp), ServiceName, Timestamp)
      TTL toDateTime(Timestamp) + toIntervalDay(_retention_days) DELETE WHERE _retention_days > 0
      SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1, enable_block_number_column = 1, enable_block_offset_column = 1;

CREATE TABLE IF NOT EXISTS otel.logs_kv_rollup_15m
(
    ProjectId        UInt32,
    Timestamp        DateTime,
    ColumnIdentifier LowCardinality(String),
    Key              LowCardinality(String),
    Value            String,
    count            UInt64,
    _retention_days  UInt16,
    INDEX idx_count_minmax count TYPE minmax GRANULARITY 1,
    INDEX idx_timestamp_minmax Timestamp TYPE minmax GRANULARITY 1
) ENGINE = SummingMergeTree
      PARTITION BY (toDate(Timestamp), _retention_days)
      ORDER BY (ProjectId, ColumnIdentifier, Key, Timestamp, Value, _retention_days)
      TTL Timestamp + toIntervalDay(_retention_days) DELETE WHERE _retention_days > 0
      SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1;

CREATE TABLE IF NOT EXISTS otel.logs_attribute_values
(
    Day            Date,
    ProjectId      UInt16,
    Source         Enum8('log_global' = 0, 'resource' = 1, 'scope' = 2, 'log' = 3),
    AttributeKey   LowCardinality(String),
    ValueType      Enum8('string' = 0, 'int' = 1, 'float' = 2, 'bool' = 3),
    AttributeValue String,
    Count          UInt64
)
    ENGINE = SummingMergeTree(Count)
        PARTITION BY Day
        ORDER BY (ProjectId, Source, ValueType, AttributeKey, AttributeValue)
        TTL Day + INTERVAL 1 MONTH
        SETTINGS ttl_only_drop_parts = 1;



-- =====================================================================================
-- OTEL MATERIALIZED VIEWS
-- All materialized views are placed at the end of the script to ensure
-- all referenced tables and functions exist before the views are created.
-- =====================================================================================
CREATE MATERIALIZED VIEW IF NOT EXISTS otel.logs_kv_rollup_15m_mv TO otel.logs_kv_rollup_15m
AS
SELECT ProjectId,
       toStartOfFifteenMinutes(Timestamp) AS Timestamp,
       'NativeColumn'                     AS ColumnIdentifier,
       kv.1                               AS Key,
       kv.2                               AS Value,
       count()                            AS count,
       _retention_days
FROM otel.logs
         ARRAY JOIN [
    ('SeverityText', CAST(SeverityText AS String)),
    ('ServiceName', CAST(ServiceName AS String)),
    ('ScopeName', ScopeName),
    ('ScopeVersion', CAST(ScopeVersion AS String)),
    ('ResourceSchemaUrl', CAST(ResourceSchemaUrl AS String)),
    ('ScopeSchemaUrl', CAST(ScopeSchemaUrl AS String)),
    ('__otel_materialized_k8s.cluster.name', CAST(`__otel_materialized_k8s.cluster.name` AS String)),
    ('__otel_materialized_k8s.container.name', CAST(`__otel_materialized_k8s.container.name` AS String)),
    ('__otel_materialized_k8s.deployment.name', CAST(`__otel_materialized_k8s.deployment.name` AS String)),
    ('__otel_materialized_k8s.namespace.name', CAST(`__otel_materialized_k8s.namespace.name` AS String)),
    ('__otel_materialized_k8s.node.name', CAST(`__otel_materialized_k8s.node.name` AS String)),
    ('__otel_materialized_k8s.pod.name', CAST(`__otel_materialized_k8s.pod.name` AS String)),
    ('__otel_materialized_k8s.pod.uid', CAST(`__otel_materialized_k8s.pod.uid` AS String)),
    ('__otel_materialized_deployment.environment.name',
     CAST(`__otel_materialized_deployment.environment.name` AS String))
    ] AS kv
GROUP BY ProjectId, Timestamp, ColumnIdentifier, Key, Value, _retention_days;

CREATE MATERIALIZED VIEW IF NOT EXISTS otel.logs_attribute_values_mv
    TO otel.logs_attribute_values AS
SELECT toDate(Timestamp) AS Day,
       ProjectId,
       Attr.1            AS Source,
       Attr.2            AS AttributeKey,
       multiIf(
               toInt64OrNull(Attr.3) IS NOT NULL, 'int',
               toFloat64OrNull(Attr.3) IS NOT NULL, 'float',
               lower(Attr.3) IN ('true', 'false'), 'bool',
               'string') AS ValueType,
       Attr.3            AS AttributeValue,
       count()           AS Count
FROM otel.logs
         ARRAY JOIN arrayConcat(
        [
            ('log_global', 'ServiceName', toString(ServiceName)),
            ('log_global', 'ResourceSchemaUrl', toString(ResourceSchemaUrl)),
            ('log_global', 'ScopeSchemaUrl', toString(ScopeSchemaUrl)),
            ('log_global', 'ScopeName', toString(ScopeName)),
            ('log_global', 'ScopeVersion', toString(ScopeVersion)),
            ('log_global', 'EventName', toString(EventName))
            ],
        arrayMap((k, v) -> ('resource', toString(k), v), mapKeys(ResourceAttributes), mapValues(ResourceAttributes)),
        arrayMap((k, v) -> ('scope', toString(k), v), mapKeys(ScopeAttributes), mapValues(ScopeAttributes)),
        arrayMap((k, v) -> ('log', toString(k), v), mapKeys(LogAttributes), mapValues(LogAttributes))
                    ) AS Attr
WHERE notEmpty(Attr.3) AND NOT startsWith(AttributeKey, 'openreplay.')
GROUP BY Day, ProjectId, Source, AttributeKey, ValueType, AttributeValue;


CREATE OR REPLACE FUNCTION openreplay_migration_state AS() -> -1;
