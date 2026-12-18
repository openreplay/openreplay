SELECT throwIf((SELECT openreplay_version()) != 'v1.26.0-ee', 'Current version does not match v1.26.0-ee') AS check;
SELECT throwIf((SELECT openreplay_migration_state()) != 3, 'Previous step is not done') AS check;
ALTER TABLE product_analytics.all_properties
    DROP COLUMN IF EXISTS display_name,
    DROP COLUMN IF EXISTS description,
    DROP COLUMN IF EXISTS status,
    DROP COLUMN IF EXISTS _edited_by_user
    SETTINGS max_execution_time = 0;
CREATE OR REPLACE FUNCTION openreplay_migration_state AS() -> 4;
