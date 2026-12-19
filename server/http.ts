import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { root, development, Store, type Job, type Asset, hash, id, pathOf, active } from './store.js';
import { workerEnv } from '../scripts/platform.js';
import { Queue, python } from './queue.js';
import {
  Problem,
  capabilities,
  limits,
  storage,
  availableSpace,
  manifest,
  validate,
  fail,
} from './policy.js';

const execute = promisify(execFile);
const files: Record<string, [string, string]> = {
  '/': ['dashboard/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['dist/dashboard/app.js', 'text/javascript; charset=utf-8'],
  '/icons.js': ['dist/dashboard/icons.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['dashboard/style.css', 'text/css; charset=utf-8'],
  '/mark.svg': ['dashboard/mark.svg', 'image/svg+xml'],
  '/openapi.json': ['docs/openapi.json', 'application/json'],
};
async function body(req: IncomingMessage, max: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new Problem(413, 'too_large', '업로드 용량 한도를 초과했습니다.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function json(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json')
    throw new Problem(415, 'invalid_type', 'application/json이 필요합니다.');
  const raw = await body(req, 65536);
  try {
    return JSON.parse(raw.toString());
  } catch {
    return fail('JSON 형식을 확인하세요.');
  }
}
function send(res: ServerResponse, code: number, value: unknown) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}
async function stream(res: ServerResponse, path: string, type: string) {
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': statSync(path).size });
  await pipeline(createReadStream(path), res);
}

export function application(db: Store, queue: Queue) {
  const cookie = 'atelier=' + randomBytes(32).toString('base64url');
  let uploads = 0;
  const server = createServer((req, res) => {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' blob: data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; style-src 'self' 'unsafe-inline'",
    );
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Referrer-Policy', 'no-referrer');
    route(req, res).catch((err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof Problem) send(res, err.status, { error: err.code, message: err.message });
      else {
        console.error('Request error:', err.code || err.name);
        send(res, 500, { error: 'internal_error', message: '요청을 처리하지 못했습니다.' });
      }
    });
  });
  server.requestTimeout = 60000;
  async function route(req: IncomingMessage, res: ServerResponse) {
    const h = req.headers,
      method = req.method,
      get = method === 'GET',
      post = method === 'POST';
    const host = '127.0.0.1:' + req.socket.localPort;
    if (
      h.host !== host ||
      (h.origin && h.origin !== 'http://' + host) ||
      (h['sec-fetch-site'] && !['none', 'same-origin'].includes(String(h['sec-fetch-site'])))
    )
      throw new Problem(403, 'forbidden', '이 컴퓨터에서 직접 접속하세요.');
    const uri = new URL(req.url!, 'http://' + host);
    const pathname = uri.pathname;
    if (get && Object.hasOwn(files, pathname)) {
      if (pathname === '/' && h['sec-fetch-mode'] === 'navigate' && h['sec-fetch-dest'] === 'document')
        res.setHeader('Set-Cookie', cookie + '; HttpOnly; Path=/; SameSite=Strict');
      const [path, mime] = files[pathname];
      return stream(res, join(root, path), mime);
    }
    const session = !h.authorization && h.cookie?.split(/;\s*/).includes(cookie);
    const owner = session
      ? 'dashboard'
      : h.authorization?.startsWith('Bearer ')
        ? db.agent(h.authorization.slice(7))
        : undefined;
    if (!owner) throw new Problem(401, 'unauthorized', '토큰을 확인하거나 페이지를 새로고침하세요.');
    if (session && !get && h.origin !== 'http://' + host)
      throw new Problem(403, 'forbidden', '페이지를 새로고침하세요.');
    if (get && pathname === '/v1/health') {
      const profiles = capabilities().profiles;
      return send(res, 200, {
        ok: true,
        simulated: development,
        ready: profiles.some((p) => p.available),
        loaded: queue.loaded || null,
        running: queue.current?.id || null,
        queued: db.pending().filter((j) => j.state === 'queued').length,
        free_bytes: storage(),
        version: '0.1.0',
      });
    }
    if (get && pathname === '/v1/capabilities') return send(res, 200, capabilities());
    const sampleNames = ['pond', 'train', 'spring', 'stage', 'alpha', 'base-horror'];
    const samples = join(root, 'dashboard/examples');
    if (get && pathname === '/v1/examples') {
      return send(
        res,
        200,
        sampleNames
          .filter((name) => existsSync(join(samples, name + '.png')))
          .map((name) => {
            const { req, outputs, applied_prompt, ...metrics } = JSON.parse(
              readFileSync(join(samples, name + '.json'), 'utf8'),
            );
            return {
              id: name,
              state: 'succeeded',
              request: {
                prompt_mode: 'direct',
                count: 1,
                references: [],
                strength: 1,
                transparent: false,
                ...req,
              },
              model: manifest(req.profile),
              metrics,
              applied_prompt,
              outputs: [{ ...outputs[0], id: name, kind: 'examples', width: req.width, height: req.height }],
            };
          }),
      );
    }
    const sample = pathname.split('/').at(-1)!;
    if (
      get &&
      pathname === '/v1/examples/' + sample &&
      sampleNames.includes(sample) &&
      existsSync(join(samples, sample + '.png'))
    )
      return stream(res, join(samples, sample + '.png'), 'image/png');
    if (pathname.startsWith('/v1/tokens')) {
      if (!session) throw new Problem(403, 'forbidden', '대시보드에서만 토큰을 관리할 수 있습니다.');
      if (pathname === '/v1/tokens') {
        if (get) return send(res, 200, db.tokens());
        if (post) {
          const name = (await json(req))?.name;
          if (typeof name !== 'string' || !name.trim() || name.length > 50)
            return fail('이름은 1~50자로 입력하세요.');
          return send(res, 201, db.issue(name.trim()));
        }
      }
      if (method === 'DELETE' && db.revoke(pathname.slice('/v1/tokens/'.length)))
        return send(res, 200, { revoked: true });
    }
    if (post && pathname === '/v1/assets') {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(h['content-type'] || ''))
        throw new Problem(415, 'invalid_type', 'PNG, JPEG, WebP만 가능합니다.');
      availableSpace();
      if (uploads >= 3) throw new Problem(429, 'busy', '업로드가 진행 중입니다. 잠시 후 다시 시도하세요.');
      uploads++;
      const a = { id: id('asset'), kind: 'inputs' } as Asset;
      const path = pathOf(a),
        tmp = path + '.upload';
      try {
        const raw = await body(req, limits.max_bytes);
        writeFileSync(tmp, raw, { flag: 'wx', mode: 0o600 });
        try {
          const result = await execute(python, [join(root, 'worker/inspect_asset.py'), tmp, path], {
            timeout: 30000,
            env: workerEnv(),
          });
          Object.assign(a, JSON.parse(result.stdout), { bytes: statSync(path).size });
        } catch {
          rmSync(path, { force: true });
          throw new Problem(
            422,
            'invalid_image',
            '손상됐거나 크기가 맞지 않는 이미지입니다. 정지 이미지 16MP 이하를 사용하세요.',
          );
        }
        db.put(a);
        return send(res, 201, a);
      } finally {
        uploads--;
        rmSync(tmp, { force: true });
      }
    }
    const asset = /^\/v1\/assets\/(asset_[a-f0-9]{32})$/.exec(pathname);
    if (get && asset) {
      const a = db.getAsset(asset[1]);
      if (a && existsSync(pathOf(a))) {
        if (uri.searchParams.has('download'))
          res.setHeader('Content-Disposition', 'attachment; filename="' + a.id + '.png"');
        return stream(res, pathOf(a), 'image/png');
      }
    }
    if (pathname === '/v1/jobs') {
      if (get) {
        const offset = Number(uri.searchParams.get('offset') || 0),
          limit = Number(uri.searchParams.get('limit') || 50);
        if (
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          !Number.isInteger(limit) ||
          limit < 1 ||
          limit > 100
        )
          fail('목록 범위를 확인하세요.');
        return send(res, 200, { jobs: db.list(limit, offset), pending: db.pending().map((j) => j.id) });
      }
      if (post) {
        const value = await json(req);
        const idem = h['idempotency-key'];
        if (idem !== undefined && (typeof idem !== 'string' || !/^[-A-Za-z0-9_.:]{1,128}$/.test(idem)))
          fail('요청 키를 확인하세요.');
        const key = idem ? hash(owner + '/' + idem) : null;
        const fp = hash(JSON.stringify(value, Object.keys(value || {}).sort()));
        const prior = key && db.existing(key);
        if (prior) {
          if (prior.fingerprint !== fp)
            throw new Problem(409, 'key_conflict', '같은 요청 키에 다른 설정이 있습니다.');
          return send(res, 202, db.get(String(prior.id)));
        }
        const params = validate(value, db);
        if (db.pending().length >= 32) throw new Problem(429, 'queue_full', '대기열이 가득 찼습니다.');
        const job: Job = {
          id: id('job'),
          state: 'queued',
          created: Date.now(),
          request: params,
          model: {
            ...manifest(params.profile, params.enhancer),
            ...(development ? { engine: 'preview' } : {}),
          },
          outputs: [],
        };
        db.add(job, key, fp);
        send(res, 202, job);
        queue.pump();
        return;
      }
    }
    const match = /^\/v1\/jobs\/(job_[a-f0-9]{32})(?:\/(cancel|events))?$/.exec(pathname);
    if (match) {
      const j = db.get(match[1]);
      if (j) {
        if (get && !match[2]) return send(res, 200, j);
        if (post && match[2] === 'cancel') return send(res, 200, queue.cancel(j));
        if (get && match[2] === 'events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
          const ping = setInterval(() => res.write(': heartbeat\n\n'), 15000);
          const event = (value: Job) => {
            res.write('data: ' + JSON.stringify(value) + '\n\n');
            if (!active(value)) res.end();
          };
          res.once('close', () => {
            clearInterval(ping);
            queue.off(j.id, event);
          });
          queue.on(j.id, event);
          event(j);
          return;
        }
      }
    }
    throw new Problem(404, 'not_found', '요청한 항목이 없습니다.');
  }
  return server;
}
