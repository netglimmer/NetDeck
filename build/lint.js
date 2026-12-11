'use strict';

/* 跨平台入口：不依赖 npm scripts 里的 shell 语法，直接调用随包的 ESLint。 */
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const ESLINT = path.join(__dirname, 'tools', 'lint', 'node_modules', 'eslint', 'bin', 'eslint.js');
if (!fs.existsSync(ESLINT)) {
  console.error('missing lint tool: run "npm ci --prefix build/tools/lint" first');
  process.exit(1);
}

const result = spawnSync(process.execPath, [
  ESLINT,
  '--config', path.join(ROOT, 'eslint.config.mjs'),
  '--max-warnings', String(process.env.NETDECK_LINT_MAX_WARNINGS || 9999),
  'netdeck/js',
  'netdeck/desktop'
], { cwd: ROOT, stdio: 'inherit' });

process.exit(result.status == null ? 1 : result.status);
