// Stage the agent helper as the installer ships it, in `stage/`: `package.json`, `dist/` and the
// production `node_modules`. `tauri.conf.json` bundles `stage/` as the `agent-host` resource, and
// `npm run build:agent-host` (part of `beforeBuildCommand`) runs this. It builds from a copy, so
// the helper's own `dist/` and `node_modules/` are left alone.
import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stage = path.join(root, 'stage');

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage);
for (const name of ['package.json', 'package-lock.json', 'tsconfig.json', 'src']) {
  cpSync(path.join(root, name), path.join(stage, name), { recursive: true });
}

const run = (cmd) => execSync(cmd, { cwd: stage, stdio: 'inherit' });
// The SDK's own Claude Code binaries are optional dependencies, hundreds of MB each. The helper
// never runs them: it runs the installed `claude` (src/claude-path.ts). No install scripts: only
// dev tools have them, and esbuild's fails without its optional binary.
run('npm ci --include=dev --omit=optional --ignore-scripts --no-audit --no-fund');
run('npx tsc -p .');
// Then only what it runs: `npm prune --omit=dev` keeps the dev tools, so install afresh.
for (const name of ['node_modules', 'src', 'tsconfig.json']) {
  rmSync(path.join(stage, name), { recursive: true, force: true });
}
run('npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund');

if (!existsSync(path.join(stage, 'dist', 'main.js'))) {
  throw new Error(`the staged agent helper has no dist/main.js: ${stage}`);
}
console.log(`staged the agent helper in ${stage}`);
