SELECT throwIf((SELECT openreplay_version()) != 'v2.0.0-ee', 'Current version does not match v2.0.0-ee') AS check;
SELECT throwIf((SELECT openreplay_migration_state()) != 1, 'Previous step is not done') AS check;

DROP TABLE IF EXISTS experimental.sessions_feature_flags;

CREATE OR REPLACE FUNCTION openreplay_migration_state AS() -> 2;
