SELECT throwIf((SELECT openreplay_version()) != 'v1.24.0-ee', 'Current version does not match v1.24.0-ee') AS check;
SELECT throwIf((SELECT openreplay_migration_state()) != 20, 'Previous step is not done') AS check;
ALTER TABLE experimental.sessions
    ADD COLUMN IF NOT EXISTS is_vault BOOL DEFAULT FALSE AFTER metadata_10
    SETTINGS max_execution_time = 0;
CREATE OR REPLACE FUNCTION openreplay_migration_state AS() -> -1;
