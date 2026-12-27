#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';

export const MANAGED_BACKUP_COMPONENTS = [
  'config',
  'groups',
  'sessions',
  'skills',
  'mcp-servers',
  'plugins',
  'memory',
  'avatars',
  'extra',
  'builtin-skills',
  'attachments',
  'brand-assets',
  'db',
];

function writeManifest(dataDir) {
  const presentComponents = MANAGED_BACKUP_COMPONENTS.filter((component) =>
    fs
      .statSync(path.join(dataDir, component), { throwIfNoEntry: false })
      ?.isDirectory(),
  );

  fs.writeFileSync(
    path.join(dataDir, 'backup-manifest.json'),
    `${JSON.stringify(
      {
        formatVersion: 2,
        managedComponents: MANAGED_BACKUP_COMPONENTS,
        presentComponents,
        excludedTransientComponents: ['ipc', 'env', 'streaming-buffer', 'logs'],
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
}

if (
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === import.meta.filename
) {
  const target = process.argv[2];
  if (target === '--directories') {
    // SQLite has its own snapshot step; only copy the remaining directories.
    console.log(
      MANAGED_BACKUP_COMPONENTS.filter((name) => name !== 'db').join(' '),
    );
  } else if (target) {
    writeManifest(path.resolve(target));
  } else {
    console.error(
      'Usage: node scripts/backup-manifest.mjs <staged-data-dir> | --directories',
    );
    process.exitCode = 2;
  }
}
