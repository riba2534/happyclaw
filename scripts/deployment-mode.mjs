#!/usr/bin/env node
// Print the effective deployment mode for Makefile targets (no dependencies,
// run from the repository root). Same per-key order as src/deployment-mode.ts:
// <dataDir>/config/system-settings.json `deploymentMode`, then
// HAPPYCLAW_DEPLOYMENT_MODE (process env, then .env), then multi_user.
import fs from 'node:fs';
import path from 'node:path';
import { loadProjectEnv, resolveDataDir } from '../src/data-dir.mjs';

const MODES = new Set(['multi_user', 'single_user_host']);
const parse = (value) =>
  typeof value === 'string' && MODES.has(value.trim()) ? value.trim() : null;

function fromSettings(dataDir) {
  try {
    const file = path.join(dataDir, 'config', 'system-settings.json');
    return parse(JSON.parse(fs.readFileSync(file, 'utf8')).deploymentMode);
  } catch {
    return null;
  }
}

const root = process.argv[2] ?? process.cwd();
loadProjectEnv(root);
process.stdout.write(
  (fromSettings(resolveDataDir(root)) ??
    parse(process.env.HAPPYCLAW_DEPLOYMENT_MODE) ??
    'multi_user') + '\n',
);
