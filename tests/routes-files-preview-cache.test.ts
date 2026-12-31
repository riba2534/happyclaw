import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

const tmpDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'happyclaw-preview-cache-'),
);
const groupsDir = path.join(tmpDir, 'groups');
const workspaceDir = path.join(groupsDir, 'preview-workspace');

const dbMocks = vi.hoisted(() => ({ getRegisteredGroup: vi.fn() }));

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: tmpDir,
    GROUPS_DIR: groupsDir,
    STORE_DIR: path.join(tmpDir, 'db'),
  };
});

vi.mock('../src/logger.js', () => ({
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));

vi.mock('../src/middleware/auth.ts', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('user', {
      id: 'member-user',
      username: 'member-user',
      role: 'member',
      status: 'active',
      permissions: [],
    });
    return next();
  },
}));

vi.mock('../src/db.js', () => ({
  getRegisteredGroup: dbMocks.getRegisteredGroup,
}));

vi.mock('../src/web-context.js', () => ({
  canAccessGroup: () => true,
  isHostExecutionGroup: () => false,
  hasHostExecutionPermission: () => true,
}));

const routes = (await import('../src/routes/files.js')).default;
const { TEXT_PREVIEW_EXTENSIONS } = await import('../web/src/lib/file-preview');

const encoded = Buffer.from('pic.png').toString('base64url');
const URL = `http://localhost/web%3Apreview/files/preview/${encoded}`;

beforeEach(() => {
  fs.rmSync(workspaceDir, { recursive: true, force: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'pic.png'), Buffer.alloc(2048, 1));
  dbMocks.getRegisteredGroup.mockReset();
  dbMocks.getRegisteredGroup.mockImplementation((jid: string) =>
    jid === 'web:preview'
      ? {
          jid,
          name: 'Preview workspace',
          folder: 'preview-workspace',
          added_at: '2026-10-28T00:00:00.000Z',
          executionMode: 'container',
          created_by: 'member-user',
          is_home: false,
        }
      : undefined,
  );
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('GET /:jid/files/preview/:path caching', () => {
  test('returns cache validators and serves 304 for a matching ETag', async () => {
    const first = await routes.request(URL);
    expect(first.status).toBe(200);
    // Revalidate on every open: a file the Agent just overwrote must show up
    // at once, not after a freshness window.
    expect(first.headers.get('Cache-Control')).toBe('private, no-cache');
    const etag = first.headers.get('ETag');
    expect(etag).toMatch(/^W\/"/);
    expect(first.headers.get('Last-Modified')).toBeTruthy();
    expect((await first.arrayBuffer()).byteLength).toBe(2048);

    const again = await routes.request(URL, {
      headers: { 'If-None-Match': etag! },
    });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');
    expect(again.headers.get('ETag')).toBe(etag);
  });

  test.skipIf(process.platform !== 'linux')(
    'HEAD does not leave the file open',
    async () => {
      // Larger than the stream buffers, so the stream cannot just run dry.
      fs.writeFileSync(
        path.join(workspaceDir, 'pic.png'),
        Buffer.alloc(4 * 1024 * 1024, 1),
      );
      const res = await routes.request(URL, { method: 'HEAD' });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('');
      const openUnderWorkspace = () =>
        fs.readdirSync('/proc/self/fd').filter((fd) => {
          try {
            return fs
              .readlinkSync(`/proc/self/fd/${fd}`)
              .startsWith(workspaceDir);
          } catch {
            return false;
          }
        });
      // The stream opens the file asynchronously: let it settle first.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(openUnderWorkspace()).toEqual([]);
    },
  );

  test('HEAD still answers when middleware outside the module sets headers afterwards', async () => {
    // As in web.ts: cors wraps the file routes and sets headers after them.
    const { Hono } = await import('hono');
    const { cors } = await import('hono/cors');
    const app = new Hono();
    app.use('/api/*', cors({ origin: 'http://localhost', credentials: true }));
    app.route('/api/groups', routes);
    const route = URL.replace(
      'http://localhost/',
      'http://localhost/api/groups/',
    );
    const res = await app.request(route, {
      method: 'HEAD',
      headers: { Origin: 'http://localhost' },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
    expect(res.headers.get('ETag')).toBeTruthy();
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(
      'http://localhost',
    );
  });

  test('a changed file gets a new ETag and a full response', async () => {
    const etag = (await routes.request(URL)).headers.get('ETag')!;
    const file = path.join(workspaceDir, 'pic.png');
    fs.writeFileSync(file, Buffer.alloc(4096, 2));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));

    const res = await routes.request(URL, {
      headers: { 'If-None-Match': etag },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('ETag')).not.toBe(etag);
    expect((await res.arrayBuffer()).byteLength).toBe(4096);
  });

  test('uses RFC 5987 filename*=UTF-8 for non-inline attachment downloads with Unicode and special chars', async () => {
    const fileName = "需求表(终版)'*.xlsx";
    fs.writeFileSync(
      path.join(workspaceDir, fileName),
      Buffer.from('PK\x03\x04'),
    );
    const xlsxUrl = `http://localhost/web%3Apreview/files/preview/${Buffer.from(fileName).toString('base64url')}`;
    const res = await routes.request(xlsxUrl);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Content-Security-Policy')).toContain('sandbox');
    const disposition = res.headers.get('Content-Disposition') ?? '';
    expect(disposition).toContain('attachment; filename="___(__)\'*.xlsx"');
    expect(disposition).toContain(
      "filename*=UTF-8''%E9%9C%80%E6%B1%82%E8%A1%A8%28%E7%BB%88%E7%89%88%29%27%2A.xlsx",
    );
  });
});

describe('files the Web previews', () => {
  const read = (route: 'content' | 'preview', name: string) =>
    routes.request(
      `http://localhost/web%3Apreview/files/${route}/${Buffer.from(name).toString('base64url')}`,
    );

  test('content serves every extension the Web shows as text', async () => {
    const refused: string[] = [];
    for (const ext of TEXT_PREVIEW_EXTENSIONS) {
      fs.writeFileSync(path.join(workspaceDir, `sample.${ext}`), 'text');
      const res = await read('content', `sample.${ext}`);
      if (res.status !== 200) refused.push(ext);
    }
    expect(refused).toEqual([]);
  });

  test('HTML is never served inline by preview', async () => {
    for (const ext of ['html', 'htm']) {
      fs.writeFileSync(path.join(workspaceDir, `page.${ext}`), '<p>hi</p>');
      const res = await read('preview', `page.${ext}`);
      expect(res.headers.get('Content-Type')).toBe('application/octet-stream');
      expect(res.headers.get('Content-Disposition')).toMatch(/^attachment/);
    }
  });

  test('preview serves AVIF as an image', async () => {
    fs.writeFileSync(path.join(workspaceDir, 'photo.avif'), 'avif');
    const res = await read('preview', 'photo.avif');
    expect(res.headers.get('Content-Type')).toBe('image/avif');
  });

  test('content returns ETag validators and answers 304 on matching If-None-Match', async () => {
    const file = path.join(workspaceDir, 'report.md');
    fs.writeFileSync(file, '# v1');
    const url = `http://localhost/web%3Apreview/files/content/${Buffer.from('report.md').toString('base64url')}`;

    const first = await routes.request(url);
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe('private, no-cache');
    const etag = first.headers.get('ETag');
    expect(etag).toMatch(/^W\/"/);
    expect(first.headers.get('Last-Modified')).toBeTruthy();
    expect(await first.json()).toEqual({ content: '# v1', size: 4 });

    const hit = await routes.request(url, {
      headers: { 'If-None-Match': etag! },
    });
    expect(hit.status).toBe(304);
    expect(await hit.text()).toBe('');
    expect(hit.headers.get('ETag')).toBe(etag);

    fs.writeFileSync(file, '# v2 updated');
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    const updated = await routes.request(url, {
      headers: { 'If-None-Match': etag! },
    });
    expect(updated.status).toBe(200);
    expect(updated.headers.get('ETag')).not.toBe(etag);
    expect(await updated.json()).toEqual({
      content: '# v2 updated',
      size: 12,
    });

    // Same-length atomic replacement preserving original mtime still invalidates ETag via inode/ctime.
    const etag2 = updated.headers.get('ETag')!;
    const origMtime = fs.statSync(file).mtime;
    const tmp = path.join(workspaceDir, 'report.md.tmp');
    fs.writeFileSync(tmp, '# v3 updated');
    fs.utimesSync(tmp, origMtime, origMtime);
    fs.renameSync(tmp, file);

    const replaced = await routes.request(url, {
      headers: { 'If-None-Match': etag2 },
    });
    expect(replaced.status).toBe(200);
    expect(replaced.headers.get('ETag')).not.toBe(etag2);
    expect(await replaced.json()).toEqual({
      content: '# v3 updated',
      size: 12,
    });
  });

  test('content rejects torn reads with 409 when file mutates on every read attempt', async () => {
    const file = path.join(workspaceDir, 'mutating.txt');
    fs.writeFileSync(file, 'initial-body');
    const url = `http://localhost/web%3Apreview/files/content/${Buffer.from('mutating.txt').toString('base64url')}`;

    const realOpen = fs.promises.open.bind(fs.promises);
    const openSpy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (...args) => {
        const handle = await realOpen(...args);
        const origStat = handle.stat.bind(handle);
        let tick = 0n;
        vi.spyOn(handle, 'stat').mockImplementation((async (opts?: any) => {
          const st = await origStat(opts);
          if (opts?.bigint) {
            tick += 1n;
            return { ...st, mtimeNs: (st as fs.BigIntStats).mtimeNs + tick };
          }
          return st;
        }) as typeof handle.stat);
        return handle;
      });

    try {
      const res = await routes.request(url);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: 'FILE_MODIFIED_DURING_READ',
      });
    } finally {
      openSpy.mockRestore();
    }
  });

  test('HEAD on download returns attachment headers and Content-Length without body', async () => {
    const url = `http://localhost/web%3Apreview/files/download/${encoded}`;
    const res = await routes.request(url, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Disposition')).toMatch(/^attachment;/);
    expect(res.headers.get('Content-Length')).toBe('2048');
    expect(await res.text()).toBe('');
  });

  test('content tells a file that is too large from an unsupported type', async () => {
    // Sparse, so nothing is actually written.
    fs.writeFileSync(path.join(workspaceDir, 'export.csv'), '');
    fs.truncateSync(
      path.join(workspaceDir, 'export.csv'),
      10 * 1024 * 1024 + 1,
    );
    const tooLarge = await read('content', 'export.csv');
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toMatchObject({ code: 'FILE_TOO_LARGE' });

    fs.writeFileSync(path.join(workspaceDir, 'app.bin'), 'bin');
    expect((await read('content', 'app.bin')).status).toBe(400);
  });
});
