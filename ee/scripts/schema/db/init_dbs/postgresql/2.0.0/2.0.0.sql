\set previous_version 'v1.28.0-ee'
\set next_version 'v2.0.0-ee'
SELECT openreplay_version()                       AS current_version,
       openreplay_version() = :'previous_version' AS valid_previous,
       openreplay_version() = :'next_version'     AS is_next
\gset

\if :valid_previous
\echo valid previous DB version :'previous_version', starting DB upgrade to :'next_version'
BEGIN;
SELECT format($fn_def$
CREATE OR REPLACE FUNCTION openreplay_version()
    RETURNS text AS
$$
SELECT '%1$s'
$$ LANGUAGE sql IMMUTABLE;
$fn_def$, :'next_version')
\gexec

--

DO
$$
    BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'saved_search_scope') THEN
            CREATE TYPE public.saved_search_scope AS ENUM ('sessions', 'logs');
        END IF;
    END
$$;

ALTER TABLE public.saved_searches
    ADD COLUMN IF NOT EXISTS scope public.saved_search_scope NOT NULL DEFAULT 'sessions';

ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS mcp_jwt_iat timestamp without time zone NULL DEFAULT NULL;

ALTER TABLE IF EXISTS public.traces
    ADD COLUMN IF NOT EXISTS project_id integer NULL;

CREATE INDEX IF NOT EXISTS traces_tenant_id_project_id_created_at_idx
    ON public.traces (tenant_id, project_id, created_at);

CREATE TABLE IF NOT EXISTS public.audits
(
    audit_id              uuid                        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    project_id            integer                     NOT NULL REFERENCES public.projects (project_id) ON DELETE CASCADE,
    user_id               integer                     NOT NULL REFERENCES public.users (user_id) ON DELETE CASCADE,
    name                  text                        NULL,
    segment_id            text                        NULL,
    segment_name          text                        NULL,
    filter_group          jsonb                       NOT NULL DEFAULT '{}'::jsonb,
    report_type           text                        NULL,
    type_inputs           jsonb                       NOT NULL DEFAULT '{}'::jsonb,
    period_days           smallint                    NOT NULL,
    sample_size           integer                     NOT NULL,
    requested_sample_size integer                     NOT NULL,
    matched_sessions      integer                     NULL,
    matched_users         integer                     NULL,
    segments              jsonb                       NOT NULL DEFAULT '[]'::jsonb,
    period_start          timestamp without time zone NULL,
    period_end            timestamp without time zone NULL,
    period_custom         boolean                     NOT NULL DEFAULT FALSE,
    processed_sessions    integer                     NOT NULL DEFAULT 0,
    status                text                        NOT NULL DEFAULT 'queued',
    error                 text                        NULL,
    health                smallint                    NULL,
    notify                boolean                     NOT NULL DEFAULT FALSE,
    notify_user_ids       integer[]                   NOT NULL DEFAULT '{}',
    notified_at           timestamp without time zone NULL,
    metadata              jsonb                       NOT NULL DEFAULT '{}'::jsonb,
    report                jsonb                       NULL,
    pdf_key               text                        NULL,
    slides_key            text                        NULL,
    html_key              text                        NULL,
    attempts              smallint                    NOT NULL DEFAULT 0,
    created_at            timestamp without time zone NOT NULL DEFAULT (now() at time zone 'utc'),
    started_at            timestamp without time zone NULL,
    heartbeat_at          timestamp without time zone NULL,
    finished_at           timestamp without time zone NULL,
    deleted_at            timestamp without time zone NULL
);

CREATE INDEX IF NOT EXISTS audits_project_created_idx
    ON public.audits (project_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS audits_queued_idx
    ON public.audits (created_at) WHERE status = 'queued' AND deleted_at IS NULL;

UPDATE public.roles
SET permissions = (SELECT array_agg(distinct e) FROM unnest(permissions || '{AUDITS}') AS e)
WHERE NOT permissions @> '{AUDITS}'
  AND NOT service_role;

DROP TABLE IF EXISTS public.assist_events;
DROP TABLE IF EXISTS public.assist_events_aggregates;
DROP TABLE IF EXISTS public.assist_events_aggregates_logs;

COMMIT;

\elif :is_next
\echo new version detected :'next_version', nothing to do
\else
\warn skipping DB upgrade of :'next_version', expected previous version :'previous_version', found :'current_version'
\endif
