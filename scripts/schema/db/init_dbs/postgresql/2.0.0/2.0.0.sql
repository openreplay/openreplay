\set previous_version 'v1.28.0'
\set next_version 'v2.0.0'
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

-- public.tenants must hold a single row: onerow_uni only checks the value of tenant_id, it does not stop a second row.
-- If several rows exist, only the oldest one is kept (the table has no key, so rows are identified by ctid)
DO
$$
    DECLARE
        deleted_count integer;
    BEGIN
        IF NOT EXISTS (SELECT 1
                       FROM pg_constraint
                       WHERE conname = 'tenants_tenant_id_key'
                         AND conrelid = 'public.tenants'::regclass) THEN
            DELETE
            FROM public.tenants
            WHERE ctid <> (SELECT ctid
                           FROM public.tenants
                           ORDER BY created_at, ctid
                           LIMIT 1);
            GET DIAGNOSTICS deleted_count = ROW_COUNT;
            IF deleted_count > 0 THEN
                RAISE WARNING 'public.tenants had % extra row(s), only the oldest one was kept', deleted_count;
            END IF;
            ALTER TABLE public.tenants
                ADD CONSTRAINT tenants_tenant_id_key UNIQUE (tenant_id);
        END IF;
    END
$$;

COMMIT;

\elif :is_next
\echo new version detected :'next_version', nothing to do
\else
\warn skipping DB upgrade of :'next_version', expected previous version :'previous_version', found :'current_version'
\endif
