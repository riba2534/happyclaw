// Shared by the server, standalone Node scripts and Make before npm install.
// Importing this module must not initialize config.ts (it writes a secret).
import path from 'node:path';

export function loadProjectEnv(root = process.cwd()) {
  try {
    process.loadEnvFile(path.join(root, '.env'));
  } catch (error) {
    // A missing .env is normal. An unreadable one could select another DB.
    if (error.code !== 'ENOENT') throw error;
  }
}

export function resolveDataDir(root = process.cwd(), strict = false) {
  const value = process.env.HAPPYCLAW_DATA_DIR?.trim();
  const fallback = path.resolve(root, 'data');
  if (!value) return fallback;
  if (!path.isAbsolute(value)) {
    const reason = `[happyclaw] HAPPYCLAW_DATA_DIR="${value}" is not an absolute path`;
    if (strict) throw new Error(reason);
    console.warn(`${reason} and is ignored; using ${fallback}.`);
    return fallback;
  }
  const dir = path.resolve(value);
  if (dir === path.parse(dir).root || /[\r\n]/.test(value)) {
    throw new Error(`Invalid HAPPYCLAW_DATA_DIR: ${value}`);
  }
  return dir;
}

/** Maintenance must never silently operate on the fallback after a typo. */
export function maintenanceDataDir(root = process.cwd()) {
  loadProjectEnv(root);
  return resolveDataDir(root, true);
}
