# Frontend

- Run `bun run lint` before finishing a frontend change: CI fails on ESLint errors (the i18n warnings don't count). A project hook lints each file edited with Edit/Write; edits made through Bash aren't covered.
- `eslint-suppressions.json` lists old violations (mostly React Compiler rules). Don't add to it. After fixing some, run `bunx eslint app --prune-suppressions`, or CI fails on the stale entries.
