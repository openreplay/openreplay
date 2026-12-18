SELECT throwIf((SELECT openreplay_version()) != 'v1.28.0', 'Current version does not match v1.28.0') AS check;
SELECT throwIf((SELECT openreplay_migration_state()) != 0, 'Previous step is not done') AS check;

CREATE OR REPLACE FUNCTION openreplay_migration_state AS() -> 1;
