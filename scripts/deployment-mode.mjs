#!/usr/bin/env node
// Print the effective deployment mode for Makefile targets (no dependencies,
// run from the repository root). Same per-key order as src/deployment-mode.ts:
// <dataDir>/config/system-settings.json `deploymentMode`, then
// HAPPYCLAW_DEPLOYMENT_MODE (process env, then .env), then multi_user.
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';

const MODES = new Set(['multi_user', 'single_user_host']);
const parse = (value) =>
  typeof value === 'string' && MODES.has(value.trim()) ? value.trim() : null;

// The parser process.loadEnvFile() uses (src/load-env.ts), so quotes,
// inline comments and `export` read the same as in the server.
function loadDotEnv(root) {
  try {
    return parseEnv(fs.readFileSync(path.join(root, '.env'), 'utf8'));
  } catch {
    return {};
  }
}

function resolveDataDir(root, dotEnv) {
  const configured = (
    process.env.HAPPYCLAW_DATA_DIR ||
    dotEnv.HAPPYCLAW_DATA_DIR ||
    ''
  ).trim();
  return configured && path.isAbsolute(configured)
    ? path.resolve(configured)
    : path.join(root, 'data');
}

function fromSettings(dataDir) {
  try {
    const file = path.join(dataDir, 'config', 'system-settings.json');
    return parse(JSON.parse(fs.readFileSync(file, 'utf8')).deploymentMode);
  } catch {
    return null;
  }
}

const root = process.argv[2] ?? process.cwd();
const dotEnv = loadDotEnv(root);
const dataDir = resolveDataDir(root, dotEnv);
process.stdout.write(
  (fromSettings(dataDir) ??
    parse(process.env.HAPPYCLAW_DEPLOYMENT_MODE) ??
    parse(dotEnv.HAPPYCLAW_DEPLOYMENT_MODE) ??
    'multi_user') + '\n',
);
