// PostToolUse hook: lints a frontend/app file right after Claude edits it and
// hands any errors back to Claude.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const input = JSON.parse(readFileSync(0, 'utf8'));
const filePath = input.tool_input?.file_path;
if (!filePath) process.exit(0);

const file = path.resolve(input.cwd ?? '.', filePath);
let frontend = path.dirname(file);
while (!existsSync(path.join(frontend, 'eslint.config.mjs'))) {
  const parent = path.dirname(frontend);
  if (parent === frontend) process.exit(0);
  frontend = parent;
}
const rel = path.relative(frontend, file);
if (path.basename(frontend) !== 'frontend' || !/^app[\\/].*\.[jt]sx?$/.test(rel)) {
  process.exit(0);
}

const reply = (output) => {
  process.stdout.write(JSON.stringify(output));
  process.exit(0);
};
const note = (text) =>
  reply({
    hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text },
  });

const eslint = path.join(frontend, 'node_modules', '.bin', 'eslint');
if (!existsSync(eslint)) {
  // Fresh worktrees have no node_modules; say so once per session.
  const marker = path.join(tmpdir(), `claude-frontend-eslint-${input.session_id}`);
  if (existsSync(marker)) process.exit(0);
  writeFileSync(marker, '');
  note(
    `ESLint is not installed in ${frontend} (no node_modules), so your frontend edits are not being linted. ` +
      'Run `bun install` there to enable it; CI runs `bun run lint` and fails on errors.',
  );
}

// --prune-suppressions drops this file's eslint-suppressions.json entries for
// violations the edit fixed; CI fails on stale entries.
const result = spawnSync(
  eslint,
  ['--quiet', '--no-warn-ignored', '--prune-suppressions', rel],
  { cwd: frontend, encoding: 'utf8' },
);
if (result.status === 1) {
  reply({
    decision: 'block',
    reason: `ESLint errors in frontend/${rel}, fix them:\n${result.stdout}`,
  });
}
if (result.status !== 0) {
  note(`ESLint failed to run on frontend/${rel}:\n${result.stderr || result.stdout}`);
}
