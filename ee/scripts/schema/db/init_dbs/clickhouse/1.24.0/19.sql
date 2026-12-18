SELECT throwIf((SELECT openreplay_version()) != 'v1.24.0-ee', 'Current version does not match v1.24.0-ee') AS check;
SELECT throwIf((SELECT openreplay_migration_state()) != 18, 'Previous step is not done') AS check;
ALTER TABLE product_analytics.events
    ADD COLUMN IF NOT EXISTS is_vault BOOL DEFAULT FALSE AFTER error_id
    SETTINGS max_execution_time = 0;
CREATE OR REPLACE FUNCTION openreplay_migration_state AS() -> 19;
