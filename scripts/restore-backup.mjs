#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { maintenanceDataDir } from '../src/data-dir.mjs';
import { validateCatalog } from './builtin-skill-catalog.mjs';
import { MANAGED_BACKUP_COMPONENTS } from './backup-manifest.mjs';

// Older format-2 archives omit these. Restoring one leaves the corresponding
// live directories alone.
const COMPONENTS_ADDED_LATER = ['attachments', 'brand-assets'];
const TAR_LISTING_BUFFER_LIMIT = 64 * 1024 * 1024;

// Make's historical override is for maintenance, not a service setting.
// Read it from the environment instead of interpolating paths into shell code.
function makeDataDir() {
  const legacy = process.env.RUNTIME_DATA_DIR;
  if (legacy === undefined) return maintenanceDataDir();
  if (!legacy.trim() || /[\r\n]/.test(legacy)) {
    throw new Error('Invalid RUNTIME_DATA_DIR');
  }
  return path.resolve(legacy);
}

// Never move/delete arbitrary directories merely because they are named
// "config" or "groups". A fresh install may only have its pinned skills.
function checkTargetPath(dataDir) {
  const stat = fs.lstatSync(dataDir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory())
    throw new Error(`Not a real directory: ${dataDir}`);
  const real = stat ? fs.realpathSync(dataDir) : path.resolve(dataDir);
  for (const protectedDir of [process.cwd(), os.homedir()]) {
    // A service account can have a nonexistent home (e.g. /nonexistent).
    // Keep the lexical guard in that case; other lookup errors fail closed.
    let target;
    try {
      target = fs.realpathSync(protectedDir);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      target = path.resolve(protectedDir);
    }
    if (
      real === path.parse(real).root ||
      target === real ||
      target.startsWith(real + path.sep)
    ) {
      throw new Error(`Refusing protected data directory: ${dataDir}`);
    }
  }
}

// Reset leaves an empty worktrees directory in place, and Finder creates
// .DS_Store. Use the same emptiness test for the prompt and for replacement.
function targetEntries(dataDir) {
  checkTargetPath(dataDir);
  if (!fs.existsSync(dataDir)) return [];
  return fs
    .readdirSync(dataDir, { withFileTypes: true })
    .filter((entry) => {
      if (entry.name === '.DS_Store' && entry.isFile()) return false;
      if (entry.name === 'worktrees' && entry.isDirectory()) {
        return fs.readdirSync(path.join(dataDir, entry.name)).length !== 0;
      }
      return true;
    })
    .map((entry) => entry.name);
}

function checkTarget(dataDir, components) {
  const entries = targetEntries(dataDir);
  if (!entries.length) return;
  const real = fs.realpathSync(dataDir);
  const device = fs.statSync(real).dev;
  for (const component of components) {
    if (!entries.includes(component)) continue;
    const stat = fs.lstatSync(path.join(dataDir, component));
    if (!stat.isDirectory() || stat.dev !== device) {
      throw new Error(`Unsafe runtime component: ${component}`);
    }
  }
  if (
    entries.length === 1 &&
    entries[0] === 'builtin-skills' &&
    validateCatalog(path.join(real, 'builtin-skills'))
  )
    return;
  const file = path.join(real, 'db', 'messages.db');
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Not a HappyClaw data directory: ${dataDir}`);
  }
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    if (
      !db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='router_state'",
        )
        .get()
    ) {
      throw new Error(`Not a HappyClaw database: ${file}`);
    }
  } finally {
    db.close();
  }
}

// Startup migrates checkout-local store/ and groups/ only for the default
// instance. Its next boot must not undo a reset by importing an older DB.
function checkLegacyResetSources(dataDir) {
  if (
    path.basename(dataDir) !== 'data' ||
    !fs.existsSync(path.dirname(dataDir)) ||
    fs.realpathSync(path.dirname(dataDir)) !== fs.realpathSync(process.cwd())
  )
    return;
  const groups = fs.lstatSync('groups', { throwIfNoEntry: false });
  const hasGroups =
    groups && (!groups.isDirectory() || fs.readdirSync('groups').length > 0);
  const hasStore = ['messages.db', 'messages.db-wal', 'messages.db-shm'].some(
    (name) => fs.lstatSync(path.join('store', name), { throwIfNoEntry: false }),
  );
  if (hasGroups || hasStore) {
    throw new Error(
      'Refusing reset: move legacy store/messages.db* and groups/ data out of the installation first; startup would import them again.',
    );
  }
}

async function reset(port) {
  await assertPortFree(port);
  const dataDir = makeDataDir();
  checkTargetPath(dataDir);
  checkLegacyResetSources(dataDir);
  if (!fs.existsSync(dataDir)) return;
  const lock = acquireRestoreLock(path.dirname(dataDir));
  try {
    const components = [
      ...MANAGED_BACKUP_COMPONENTS,
      'ipc',
      'env',
      'logs',
      'streaming-buffer',
      'cache',
      'thumbnails',
      'agent-profile-runtime',
    ];
    checkTarget(dataDir, components);
    // Never recursively remove a configured path itself, unrelated files,
    // legacy checkout siblings, or live git worktrees.
    const worktrees = path.join(dataDir, 'worktrees');
    if (fs.existsSync(worktrees) && fs.readdirSync(worktrees).length) {
      throw new Error(
        `Resolve existing worktrees before resetting: ${worktrees}`,
      );
    }
    for (const component of components) {
      fs.rmSync(path.join(dataDir, component), {
        recursive: true,
        force: true,
      });
    }
    console.log(`Reset HappyClaw data: ${dataDir}`);
  } finally {
    releaseRestoreLock(lock);
  }
}

function usage() {
  console.error(
    'Usage:\n' +
      '  node scripts/restore-backup.mjs data-dir\n' +
      '  node scripts/restore-backup.mjs target-state <data-dir>\n' +
      '  node scripts/restore-backup.mjs reset <port>\n' +
      '  node scripts/restore-backup.mjs assert-port-free <port>\n' +
      '  node scripts/restore-backup.mjs restore <archive.tar.gz> <data-dir> <port>',
  );
  process.exit(2);
}

function parsePort(raw) {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid service port: ${raw}`);
  }
  return port;
}

function canConnect(host, port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(500, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function assertPortFree(port) {
  const listening =
    (await canConnect('127.0.0.1', port)) || (await canConnect('::1', port));
  if (listening) {
    throw new Error(
      `Refusing to restore while a service is listening on port ${port}. Stop HappyClaw first (make stop).`,
    );
  }
}

function runTar(args, errorPrefix) {
  const result = spawnSync('tar', args, {
    encoding: 'utf8',
    maxBuffer: TAR_LISTING_BUFFER_LIMIT,
  });
  if (result.error?.code === 'ENOBUFS') {
    throw new Error(
      `${errorPrefix}: archive listing exceeds the ${TAR_LISTING_BUFFER_LIMIT / 1024 / 1024} MiB safety limit`,
    );
  }
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${errorPrefix}: ${(result.stderr || result.stdout || 'tar failed').trim()}`,
    );
  }
  return result.stdout;
}

function validateArchiveEntries(archivePath) {
  const listing = runTar(
    ['-tzf', archivePath],
    'Unable to read backup archive',
  );
  const verboseListing = runTar(
    ['-tvzf', archivePath],
    'Unable to inspect backup archive types',
  );
  const entries = listing.split('\n').filter(Boolean);
  const entryTypes = verboseListing.split('\n').filter(Boolean);
  if (entries.length === 0) throw new Error('Backup archive is empty');
  if (entryTypes.length !== entries.length) {
    throw new Error('Unable to validate every backup archive entry');
  }
  for (const line of entryTypes) {
    // Tar verbose listings start with the entry type from the mode string.
    // Backups only need regular files and directories. Reject links, devices,
    // FIFOs and any future special type before extraction so an archive cannot
    // redirect writes outside the staging directory.
    if (line[0] !== '-' && line[0] !== 'd') {
      throw new Error(`Unsafe backup archive entry type: ${line[0] || '?'}`);
    }
  }
  for (const entry of entries) {
    const normalized = entry.replace(/\\/g, '/').replace(/\/$/, '');
    const segments = normalized.split('/');
    if (
      normalized.startsWith('/') ||
      segments.includes('..') ||
      (normalized !== 'data' && !normalized.startsWith('data/'))
    ) {
      throw new Error(`Unsafe backup archive entry: ${entry}`);
    }
  }
}

function validateExtractedTree(rootDir) {
  const pending = [rootDir];
  while (pending.length > 0) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const candidate = path.join(current, entry.name);
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
        throw new Error(`Unsafe extracted backup entry: ${candidate}`);
      }
      if (stat.isDirectory()) pending.push(candidate);
    }
  }
}

function hardenSensitivePermissions(stagedDataDir) {
  for (const component of ['config', 'sessions', 'db']) {
    const rootDir = path.join(stagedDataDir, component);
    if (!fs.existsSync(rootDir)) continue;
    const pending = [rootDir];
    while (pending.length > 0) {
      const current = pending.pop();
      fs.chmodSync(current, 0o700);
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const candidate = path.join(current, entry.name);
        if (entry.isDirectory()) {
          pending.push(candidate);
        } else {
          fs.chmodSync(candidate, 0o600);
        }
      }
    }
  }
}

function validateDatabase(dbPath) {
  const probe = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const result = probe.pragma('integrity_check', { simple: true });
    if (result !== 'ok') {
      throw new Error(
        `Restored SQLite integrity_check failed: ${String(result)}`,
      );
    }
  } finally {
    probe.close();
  }
}

function restoreRecordedSymlinks(stagedDataDir) {
  const metadataPath = path.join(stagedDataDir, 'backup-symlinks.json');
  if (!fs.existsSync(metadataPath)) return;
  const parsed = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  if (parsed?.formatVersion !== 1 || !Array.isArray(parsed.links)) {
    throw new Error('Unsupported or malformed backup symlink metadata');
  }
  if (parsed.links.length > 100_000) {
    throw new Error('Backup contains too many symbolic links');
  }

  const seen = new Set();
  const normalizedLinks = parsed.links.map((link) => {
    if (
      !link ||
      typeof link.path !== 'string' ||
      typeof link.target !== 'string' ||
      link.path.length === 0 ||
      link.target.length === 0 ||
      link.path.includes('\\') ||
      path.posix.isAbsolute(link.path) ||
      path.isAbsolute(link.target)
    ) {
      throw new Error('Backup contains invalid symbolic link metadata');
    }
    const segments = link.path.split('/');
    if (
      segments.some(
        (segment) => segment === '' || segment === '.' || segment === '..',
      ) ||
      !MANAGED_BACKUP_COMPONENTS.includes(segments[0]) ||
      seen.has(link.path)
    ) {
      throw new Error(`Unsafe backup symbolic link path: ${link.path}`);
    }
    seen.add(link.path);
    return link;
  });

  for (const link of normalizedLinks) {
    const segments = link.path.split('/');
    for (let index = 1; index < segments.length; index += 1) {
      if (seen.has(segments.slice(0, index).join('/'))) {
        throw new Error(
          `Backup symbolic link is nested beneath another link: ${link.path}`,
        );
      }
    }
    const candidate = path.join(stagedDataDir, ...segments);
    const resolvedTarget = path.resolve(path.dirname(candidate), link.target);
    const relativeTarget = path.relative(stagedDataDir, resolvedTarget);
    if (
      relativeTarget === '..' ||
      relativeTarget.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativeTarget)
    ) {
      throw new Error(
        `Backup symbolic link escapes restored data: ${link.path}`,
      );
    }
    const parent = path.dirname(candidate);
    if (!fs.statSync(parent, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`Backup symbolic link parent is missing: ${link.path}`);
    }
    if (fs.existsSync(candidate)) {
      throw new Error(
        `Backup symbolic link collides with an archive entry: ${link.path}`,
      );
    }
  }

  for (const link of normalizedLinks) {
    fs.symlinkSync(
      link.target,
      path.join(stagedDataDir, ...link.path.split('/')),
    );
  }
}

function readBackupManifest(stagedDataDir) {
  const manifestPath = path.join(stagedDataDir, 'backup-manifest.json');
  if (!fs.existsSync(manifestPath)) {
    // Backups created before format v2 were partial. Preserve their historical
    // behavior instead of deleting components they never knew how to capture.
    return {
      authoritative: false,
      managedComponents: MANAGED_BACKUP_COMPONENTS,
      presentComponents: MANAGED_BACKUP_COMPONENTS.filter((component) =>
        fs.existsSync(path.join(stagedDataDir, component)),
      ),
    };
  }
  const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (
    parsed?.formatVersion !== 2 ||
    !Array.isArray(parsed.managedComponents) ||
    !Array.isArray(parsed.presentComponents)
  ) {
    throw new Error('Unsupported or malformed backup manifest');
  }
  const allowed = new Set(MANAGED_BACKUP_COMPONENTS);
  const managedComponents = [...new Set(parsed.managedComponents)];
  const presentComponents = [...new Set(parsed.presentComponents)];
  if (
    MANAGED_BACKUP_COMPONENTS.some(
      (component) =>
        !managedComponents.includes(component) &&
        !COMPONENTS_ADDED_LATER.includes(component),
    ) ||
    managedComponents.some(
      (value) => typeof value !== 'string' || !allowed.has(value),
    ) ||
    presentComponents.some(
      (value) =>
        typeof value !== 'string' || !managedComponents.includes(value),
    ) ||
    !presentComponents.includes('db')
  ) {
    throw new Error('Backup manifest contains invalid components');
  }
  for (const component of presentComponents) {
    if (
      !fs
        .statSync(path.join(stagedDataDir, component), {
          throwIfNoEntry: false,
        })
        ?.isDirectory()
    ) {
      throw new Error(`Backup manifest component is missing: ${component}`);
    }
  }
  return { authoritative: true, managedComponents, presentComponents };
}

function replaceComponents(stagedDataDir, dataDir, stageRoot, manifest) {
  const rollbackDir = path.join(stageRoot, 'rollback');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(rollbackDir, { recursive: true });

  const replaced = [];
  try {
    for (const component of manifest.managedComponents) {
      const source = path.join(stagedDataDir, component);
      const hasSource = manifest.presentComponents.includes(component);
      if (!hasSource && !manifest.authoritative) continue;

      const destination = path.join(dataDir, component);
      const previous = path.join(rollbackDir, component);
      const hadPrevious = fs.existsSync(destination);
      if (hadPrevious) fs.renameSync(destination, previous);
      if (hasSource) {
        try {
          fs.renameSync(source, destination);
        } catch (error) {
          if (hadPrevious && fs.existsSync(previous)) {
            fs.renameSync(previous, destination);
          }
          throw error;
        }
      }
      replaced.push({
        destination,
        previous,
        hadPrevious,
        installed: hasSource,
      });
    }
  } catch (error) {
    for (const item of replaced.reverse()) {
      if (item.installed) {
        fs.rmSync(item.destination, { recursive: true, force: true });
      }
      if (item.hadPrevious && fs.existsSync(item.previous)) {
        fs.renameSync(item.previous, item.destination);
      }
    }
    throw error;
  }
}

// After a crash or a rollback failure this may be the only good copy of the
// previous DB. Sweep only after a successful restore to the same target.
function cleanupOrphanedRestoreStagingDirs(dataDir, excludeStageRoot) {
  const parentDir = path.dirname(dataDir);
  let entries;
  try {
    entries = fs.readdirSync(parentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('.happyclaw-restore-'))
      continue;
    const orphan = path.join(parentDir, entry.name);
    if (orphan === excludeStageRoot || orphan === dataDir) continue;
    // Multiple installations may share this parent. Never sweep another
    // target's rollback, or legacy staging whose owner cannot be proven.
    const marker = path.join(orphan, 'target');
    try {
      if (
        !fs.lstatSync(marker).isFile() ||
        fs.readFileSync(marker, 'utf8') !== path.basename(dataDir)
      )
        continue;
    } catch {
      continue;
    }
    try {
      fs.rmSync(orphan, { recursive: true, force: true });
      console.warn(
        `⚠️  Removed orphaned restore staging directory from a previous interrupted restore: ${orphan}`,
      );
    } catch (error) {
      console.warn(
        `⚠️  Failed to remove orphaned restore staging directory ${orphan}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    // Signal 0 does no actual kill — it only checks the process exists and
    // is signalable by us. Throws ESRCH if the pid is gone.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM'; // exists, owned by another user — treat as alive
  }
}

// Two concurrent restores targeting the same parentDir must not run at once:
// cleanupOrphanedRestoreStagingDirs (called after a successful restore)
// cannot distinguish "a genuinely abandoned staging dir from an earlier
// crashed run" from "another restore's staging/rollback dir that is still
// in active use right now" — both just look like a `.happyclaw-restore-*`
// directory that isn't the current process's own stageRoot. Whichever
// restore finishes first would delete the other's in-flight rollback data.
// Serialize with a PID-stamped exclusive lock file instead of trying to
// infer liveness from directory contents.
//
// Never auto-reclaim a stale lock. PID liveness is only a snapshot: between
// checking a dead owner and renaming/unlinking the file, another process can
// replace it with a fresh live lock. Portable Node filesystem APIs do not
// provide compare-and-delete for a pathname, so automatic takeover cannot be
// made race-free. Restore is destructive; fail closed and require an operator
// to verify no restore is running before removing a stale lock manually.
function acquireRestoreLock(parentDir) {
  const lockPath = path.join(parentDir, '.happyclaw-restore.lock');
  try {
    fs.writeFileSync(lockPath, String(process.pid), {
      flag: 'wx',
      mode: 0o600,
    });
    return lockPath;
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    let heldBy = NaN;
    try {
      heldBy = Number.parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
    } catch {
      // An unreadable lock is still a lock: fail closed.
    }
    if (isProcessAlive(heldBy)) {
      throw new Error(
        `Another restore (pid ${heldBy}) is already in progress for ${parentDir}. ` +
          'Wait for it to finish before starting a new restore.',
      );
    }
    throw new Error(
      `A stale or unreadable restore lock exists at ${lockPath}. ` +
        'Verify that no restore is running, remove this lock manually, then retry.',
    );
  }
}

function releaseRestoreLock(lockPath) {
  try {
    if (fs.readFileSync(lockPath, 'utf8').trim() === String(process.pid)) {
      fs.rmSync(lockPath, { force: true });
    }
  } catch {
    // Already gone or unreadable — nothing to release.
  }
}

async function restore(archiveArg, dataDirArg, port) {
  // Check immediately before any filesystem mutation as well as in Makefile's
  // early preflight, closing the prompt-to-restore race window.
  await assertPortFree(port);

  const archivePath = path.resolve(archiveArg);
  if (!dataDirArg.trim()) throw new Error('Missing restore directory');
  const dataDir = path.resolve(dataDirArg);
  checkTargetPath(dataDir);
  if (!fs.statSync(archivePath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Backup archive does not exist: ${archivePath}`);
  }
  validateArchiveEntries(archivePath);

  const parentDir = path.dirname(dataDir);
  fs.mkdirSync(parentDir, { recursive: true });
  if (
    fs.existsSync(dataDir) &&
    fs.statSync(dataDir).dev !== fs.statSync(parentDir).dev
  ) {
    throw new Error(
      `Restore needs a data directory on the same filesystem as its parent: ${dataDir}`,
    );
  }
  const lockPath = acquireRestoreLock(parentDir);
  let stageRoot;
  try {
    // Staging creation itself can fail (ENOSPC, inode exhaustion, quota,
    // permissions). Keep it inside the lock's try/finally so such an early
    // failure does not strand a stale lock that blocks every later restore.
    stageRoot = fs.mkdtempSync(path.join(parentDir, '.happyclaw-restore-'));
    fs.writeFileSync(path.join(stageRoot, 'target'), path.basename(dataDir));
    runTar(
      [
        '-xzf',
        archivePath,
        '-C',
        stageRoot,
        '--no-same-owner',
        '--no-same-permissions',
      ],
      'Unable to extract backup archive',
    );
    validateExtractedTree(stageRoot);
    const stagedDataDir = path.join(stageRoot, 'data');
    const manifest = readBackupManifest(stagedDataDir);
    hardenSensitivePermissions(stagedDataDir);
    const stagedDbDir = path.join(stagedDataDir, 'db');
    const stagedDbPath = path.join(stagedDbDir, 'messages.db');
    if (!fs.statSync(stagedDbPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('Backup archive is missing data/db/messages.db');
    }

    // A database snapshot is self-contained. Never carry stale sidecars from
    // current data or a legacy archive into the restored database.
    fs.rmSync(`${stagedDbPath}-wal`, { force: true });
    fs.rmSync(`${stagedDbPath}-shm`, { force: true });
    validateDatabase(stagedDbPath);
    // integrity_check may create empty WAL/SHM sidecars because the snapshot
    // retains WAL journal mode. They are not part of the restored state.
    fs.rmSync(`${stagedDbPath}-wal`, { force: true });
    fs.rmSync(`${stagedDbPath}-shm`, { force: true });
    restoreRecordedSymlinks(stagedDataDir);
    // Only open the destination database after the archive is proven good:
    // even readonly SQLite can create WAL and SHM sidecars.
    checkTarget(dataDir, MANAGED_BACKUP_COMPONENTS);
    try {
      replaceComponents(stagedDataDir, dataDir, stageRoot, manifest);
    } catch (error) {
      // A failure of the rollback itself must not destroy its only copy.
      const rollback = path.join(stageRoot, 'rollback');
      if (fs.existsSync(rollback) && fs.readdirSync(rollback).length) {
        console.error(
          `Rollback incomplete; recover the previous data from ${rollback}`,
        );
        stageRoot = undefined;
      }
      throw error;
    }
    cleanupOrphanedRestoreStagingDirs(dataDir, stageRoot);
  } finally {
    if (stageRoot) {
      fs.rmSync(stageRoot, { recursive: true, force: true });
    }
    releaseRestoreLock(lockPath);
  }
}

const [, , command, ...args] = process.argv;
if (command === 'data-dir' && !args.length) {
  process.stdout.write(makeDataDir());
} else if (command === 'target-state' && args.length === 1) {
  process.stdout.write(targetEntries(args[0]).length ? 'populated' : 'empty');
} else if (command === 'reset' && args.length === 1) {
  await reset(parsePort(args[0]));
} else if (command === 'assert-port-free' && args.length === 1) {
  await assertPortFree(parsePort(args[0]));
} else if (command === 'restore' && args.length === 3) {
  await restore(args[0], args[1], parsePort(args[2]));
} else {
  usage();
}
