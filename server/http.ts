import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream, createWriteStream, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { root, development, Store, type Job, type Asset, hash, id, pathOf, active } from './store.js';
import { workerEnv } from '../scripts/platform.js';
import { Queue, python } from './queue.js';
import { posePython, poseReady, resumeStages } from './composition.js';
import { deleteResults, historyPlan, selectionIds } from './history.js';
import { openOutputFolder, outputFile, outputLocation } from './output-folder.js';
import { agentGuide, apiAddresses } from './guide.js';
import { adapterPath, canonical, trainingCapabilities, type Run, type Training } from './training.js';
import {
  Problem,
  capabilities,
  limits,
  storage,
  availableSpace,
  manifest,
  resolveEngine,
  singleReference,
  validate,
  fail,
} from './policy.js';

const execute = promisify(execFile);
const files: Record<string, [string, string]> = {
  '/': ['dashboard/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['dist/dashboard/app.js', 'text/javascript; charset=utf-8'],
  '/composition.js': ['dist/dashboard/composition.js', 'text/javascript; charset=utf-8'],
  '/composition-types.js': ['dist/dashboard/composition-types.js', 'text/javascript; charset=utf-8'],
  '/pose.js': ['dist/dashboard/pose.js', 'text/javascript; charset=utf-8'],
  '/edit-plan.js': ['dist/dashboard/edit-plan.js', 'text/javascript; charset=utf-8'],
  '/presets.js': ['dist/dashboard/presets.js', 'text/javascript; charset=utf-8'],
  '/layout.js': ['dist/dashboard/layout.js', 'text/javascript; charset=utf-8'],
  '/training.js': ['dist/dashboard/training.js', 'text/javascript; charset=utf-8'],
  '/icons.js': ['dist/dashboard/icons.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['dashboard/style.css', 'text/css; charset=utf-8'],
  '/mark.svg': ['dashboard/mark.svg', 'image/svg+xml'],
  '/openapi.json': ['docs/openapi.json', 'application/json'],
  '/api-guide.md': ['docs/IMAGE-API-AGENT.ko.md', 'text/plain; charset=utf-8'],
  '/COMFYUI-API.ko.md': ['docs/COMFYUI-API.ko.md', 'text/plain; charset=utf-8'],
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

async function receiveAdapter(req: IncomingMessage, file: string) {
  if (req.headers['content-type'] !== 'application/octet-stream')
    throw new Problem(415, 'invalid_type', 'safetensors 파일을 바이너리로 보내세요.');
  const bytes = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) fail('파일 크기와 Content-Length를 확인하세요.');
  if (bytes > limits.max_lora_bytes)
    throw new Problem(413, 'too_large', 'LoRA 파일은 최대 2GiB까지 등록할 수 있습니다.');
  if (storage() < bytes + 2 * 1024 ** 3)
    throw new Problem(507, 'disk_full', 'LoRA를 등록할 디스크 공간이 부족합니다.');
  // The HTTP parser enforces Content-Length. Never buffer weights or accept a client path.
  await pipeline(req, createWriteStream(file, { flags: 'wx', mode: 0o600 }));
  const report = await execute(python, [join(root, 'worker/lora_import.py'), file], {
    env: workerEnv(), windowsHide: true, timeout: 180000,
  });
  const result = JSON.parse(report.stdout);
  if (result.error || result.bytes !== bytes || !/^[a-f0-9]{64}$/.test(result.sha256) ||
      !Number.isInteger(result.layers) || result.layers < 1 || result.layers > 224) {
    const errors = new Map([
      ['model', 'Qwen Image 2.1용 이미지 LoRA의 지원 대상과 일치하지 않습니다.'],
      ['pair', 'LoRA의 A·B 행렬 쌍이나 강도 정보가 빠졌거나 잘못되었습니다.'],
      ['shape', '가중치의 크기나 숫자 형식이 Qwen Image 2.1과 맞지 않습니다.'],
      ['values', '사용할 수 없는 숫자가 있거나 적용할 가중치가 없습니다.'],
      ['duplicate', '같은 위치의 가중치가 중복되었습니다.'],
      ['metadata', '이 파일의 세부 강도 설정은 지원하지 않습니다.'],
    ]);
    throw new Problem(422, 'invalid_lora', errors.get(result.error) ||
      '손상됐거나 지원하지 않는 형식입니다. .safetensors 파일을 확인하세요.');
  }
  return result;
}

async function downloadAdapter(res: ServerResponse, training: Training, key: string) {
  const item = training.adapter(key);
  const file = await open(adapterPath(item.id, item.source), 'r');
  try {
    // Hash and send the same file handle. Never buffer the whole model in memory.
    const digest = createHash('sha256');
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      if (res.destroyed) return;
      digest.update(chunk);
    }
    if (digest.digest('hex') !== item.sha256) {
      training.rejectAdapter(key);
      throw new Problem(409, 'lora_unavailable', '등록한 LoRA의 파일 내용이 바뀌었습니다.');
    }
    const preview = item.simulated && !item.source;
    const suffix = preview ? '.preview.json' : '.safetensors';
    res.writeHead(200, {
      'Content-Type': preview ? 'application/json' : 'application/octet-stream',
      'Content-Length': item.bytes,
      'Content-Disposition': 'attachment; filename="' + item.id + suffix + '"',
      ETag: '"' + item.sha256 + '"',
    });
    await pipeline(file.createReadStream({ start: 0, autoClose: false }), res);
  } finally {
    await file.close();
  }
}

export function application(db: Store, queue: Queue, openFolder = openOutputFolder) {
  const training = queue.training;
  const downloads = new Map<ServerResponse, string>();
  const inFlight = new Map<string, { fingerprint: string; promise: Promise<unknown> }>();
  function subscribe(res: ServerResponse, initial: Job | Run) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
    const ping = setInterval(() => res.write(': heartbeat\n\n'), 15000);
    const event = (value: Job | Run) => {
      res.write('data: ' + JSON.stringify(value) + '\n\n');
      if (!active(value)) res.end();
    };
    res.once('close', () => {
      clearInterval(ping);
      queue.off(initial.id, event);
    });
    queue.on(initial.id, event);
    event(initial);
  }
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
    if (get && pathname === '/v1/health') res.setHeader('X-Atelier-Instance', db.instance);
    const owner = session
      ? 'dashboard'
      : h.authorization?.startsWith('Bearer ')
        ? db.agent(h.authorization.slice(7))
        : undefined;
    if (!owner) throw new Problem(401, 'unauthorized', '토큰을 확인하거나 페이지를 새로고침하세요.');
    if (session && !get && h.origin !== 'http://' + host)
      throw new Problem(403, 'forbidden', '페이지를 새로고침하세요.');
    if (get && pathname === '/v1/agent-guide') {
      if (!session) throw new Problem(403, 'forbidden', '대시보드에서만 연결 정보를 확인할 수 있습니다.');
      const source = readFileSync(join(root, files['/api-guide.md'][0]), 'utf8');
      const guide = agentGuide(source, db.instance, apiAddresses(req.socket.localPort!));
      if (!uri.searchParams.has('download')) return send(res, 200, guide);
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': 'attachment; filename="Atelier-API-Guide.ko.md"',
      });
      return res.end(guide.markdown);
    }
    if (get && pathname === '/v1/health') {
      const profiles = capabilities().profiles;
      return send(res, 200, {
        ok: true,
        simulated: development,
        ready: profiles.some((p) => p.available),
        loaded: queue.loaded || null,
        loaded_engine: queue.loadedEngine ?? null,
        running: queue.current?.id || queue.run?.id || null,
        queued: [...db.pending(), ...training.pending()].filter((j) => j.state === 'queued').length,
        free_bytes: storage(),
        version: '0.1.0',
      });
    }
    if (get && pathname === '/v1/capabilities')
      return send(res, 200, {
        ...capabilities(),
        training: trainingCapabilities(),
        ...(session ? { output_location: outputLocation, history_selection: true, comfy_guide: true } : {}),
      });
    if (post && pathname === '/v1/output-folder/open') {
      if (!session) throw new Problem(403, 'forbidden', '대시보드에서만 저장 폴더를 열 수 있습니다.');
      if (uri.search) fail('저장 폴더 경로는 직접 지정할 수 없습니다.');
      await openFolder(outputFile(db, await json(req)));
      return send(res, 200, { opened: true });
    }
    const datasets = '/v1/training/datasets',
      runs = '/v1/training/runs',
      loras = '/v1/loras';
    if (get && pathname === '/v1/training') return send(res, 200, training.overview());
    if (get && pathname === datasets)
      return send(
        res,
        200,
        training
          .list('dataset', uri.searchParams)
          .map(({ id, name, trigger, count, created }) => ({ id, name, trigger, count, created })),
      );
    const dataset = /^\/v1\/training\/datasets\/(dataset_[a-f0-9]{32})$/.exec(pathname);
    if (get && dataset) return send(res, 200, training.dataset(dataset[1]));
    if (get && pathname === runs) return send(res, 200, training.list('run', uri.searchParams));
    if (get && pathname === loras) return send(res, 200, training.adapters(uri.searchParams));
    if (post && pathname === loras + '/import') {
      const idem = h['idempotency-key'];
      if (idem !== undefined && (typeof idem !== 'string' || !/^[-A-Za-z0-9_.:]{1,128}$/.test(idem)))
        fail('요청 키를 확인하세요.');
      const key = idem ? hash(owner + '/' + pathname + '/' + idem) : null;
      if (uploads >= 3) throw new Problem(429, 'busy', '자료를 처리 중입니다. 잠시 후 다시 시도하세요.');
      uploads++;
      try {
        return send(res, 201, await training.importAdapter(uri.searchParams, key, (path) => receiveAdapter(req, path)));
      } finally {
        uploads--;
      }
    }
    const lora = /^\/v1\/loras\/(lora_[a-f0-9]{32})(?:\/(file|unregister|register))?$/.exec(pathname);
    const routeRun =
      /^\/v1\/training\/runs\/(run_[a-f0-9]{32})(?:\/(cancel|events|resume|checkpoints))?$/.exec(pathname);
    const selection = pathname === '/v1/history/selection' && (post || method === 'DELETE');
    if (
      (post && routeRun && ['cancel', 'resume'].includes(routeRun[2])) ||
      (post && lora && ['register', 'unregister'].includes(lora[2])) ||
      (method === 'DELETE' && (routeRun || lora || pathname.startsWith('/v1/history/')))
    ) {
      if (
        uri.search &&
        !(pathname.startsWith('/v1/history/') && /^\?delete_files=(true|false)$/.test(uri.search))
      )
        fail('이 명령은 해당 쿼리 조건을 지원하지 않습니다.');
      if (!selection && (h['transfer-encoding'] || Number(h['content-length']) > 0)) {
        const options = await json(req);
        if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).length)
          fail('이 명령은 추가 설정을 지원하지 않습니다.');
      }
    }
    if (lora) {
      const [, key, action] = lora;
      if (get && !action) return send(res, 200, training.describeAdapter(key));
      if (get && action === 'file') {
        downloads.set(res, key);
        try {
          return await downloadAdapter(res, training, key);
        } finally {
          downloads.delete(res);
        }
      }
      if ((post && ['register', 'unregister'].includes(action)) || (method === 'DELETE' && !action)) {
        if ([...downloads.values()].includes(key))
          throw new Problem(409, 'in_use', '파일을 내려받는 중입니다. 다운로드가 끝난 뒤 다시 시도하세요.');
        return send(
          res,
          200,
          post ? training.setRegistered(key, action === 'register') : training.deleteAdapter(key),
        );
      }
    }
    const run = routeRun ? training.run(routeRun[1]) : undefined;
    if (run && get && !routeRun?.[2]) return send(res, 200, run);
    if (run && get && routeRun?.[2] === 'events') return subscribe(res, run);
    if (run && get && routeRun?.[2] === 'checkpoints') return send(res, 200, training.checkpoints(run));
    if (run && post && routeRun?.[2] === 'cancel') return send(res, 200, queue.cancelRun(run));
    if (run && method === 'DELETE' && !routeRun?.[2]) return send(res, 200, training.deleteRun(run));
    if (run && method === 'DELETE' && routeRun?.[2] === 'checkpoints')
      return send(res, 200, training.discardCheckpoints(run));
    const resume = run && routeRun?.[2] === 'resume';
    if (post && ([datasets, runs, loras].includes(pathname) || resume)) {
      const value = resume ? {} : await json(req);
      const idem = h['idempotency-key'];
      if (idem !== undefined && (typeof idem !== 'string' || !/^[-A-Za-z0-9_.:]{1,128}$/.test(idem)))
        fail('요청 키를 확인하세요.');
      const key = idem ? hash(owner + '/' + pathname + '/' + idem) : null;
      const fp = hash(canonical(value));
      const status = pathname === runs || resume ? 202 : 201;
      const prior = key && training.existing(key, fp);
      if (prior) return send(res, status, prior);
      const pending = key && inFlight.get(key);
      if (pending) {
        if (pending.fingerprint !== fp)
          throw new Problem(409, 'key_conflict', '같은 키에 다른 설정이 있습니다.');
        return send(res, status, await pending.promise);
      }
      if (status === 202) {
        const job = training.enqueue(value, key, fp, run);
        send(res, status, job);
        queue.pump();
        return;
      }
      if (uploads >= 3) throw new Problem(429, 'busy', '자료를 처리 중입니다. 잠시 후 다시 시도하세요.');
      uploads++;
      try {
        const promise =
          pathname === datasets ? training.createDataset(value, key, fp) : training.promote(value, key, fp);
        if (key) inFlight.set(key, { fingerprint: fp, promise });
        return send(res, status, await promise);
      } finally {
        uploads--;
        if (key) inFlight.delete(key);
      }
    }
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
    const pose = /^\/v1\/assets\/(asset_[a-f0-9]{32})\/pose$/.exec(pathname);
    if (post && pose) {
      await body(req, 1024);
      const a = db.getAsset(pose[1]);
      if (!a || !existsSync(pathOf(a))) throw new Problem(404, 'not_found', '사진을 찾을 수 없습니다.');
      if (!poseReady()) throw new Problem(503, 'pose_unavailable', '먼저 DWPose를 설치하세요.');
      if (uploads >= 2) throw new Problem(429, 'busy', '사진 분석 중입니다. 잠시 후 다시 시도하세요.');
      uploads++;
      try {
        const result = await execute(posePython, [join(root, 'worker/pose.py'), pathOf(a)],
          { timeout: 90000, windowsHide: true, env: workerEnv() });
        return send(res, 200, JSON.parse(result.stdout));
      } catch {
        throw new Problem(422, 'pose_analysis', '포즈 분석에 실패했습니다. 사진과 DWPose 설치 상태를 확인하세요.');
      } finally { uploads--; }
    }
    const plan = /^\/v1\/assets\/(asset_[a-f0-9]{32})\/edit-plans$/.exec(pathname);
    if (get && plan) {
      const a = db.getAsset(plan[1]);
      if (!a || !existsSync(pathOf(a))) throw new Problem(404, 'not_found', '원본 이미지를 찾을 수 없습니다.');
      // Only dimensions enter this process. Never load the model or wait for the GPU queue.
      if (uploads >= 3) throw new Problem(429, 'busy', '자료를 처리 중입니다. 잠시 후 다시 시도하세요.');
      uploads++;
      try {
        const result = await execute(python, [
          join(root, 'worker/edit_size.py'), String(a.width), String(a.height), String(singleReference),
        ], { timeout: 10000, env: workerEnv(), windowsHide: true });
        return send(res, 200, JSON.parse(result.stdout));
      } finally {
        uploads--;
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
    if ((get || method === 'DELETE' || selection) && pathname.startsWith('/v1/history/')) {
      const bulk = pathname === '/v1/history/finished';
      const entry = /^\/v1\/history\/(job_[a-f0-9]{32})(?:\/outputs\/(asset_[a-f0-9]{32}))?$/.exec(pathname);
      if (!bulk && !entry && !selection) throw new Problem(404, 'not_found', '삭제할 기록이 없습니다.');
      if ((get || post) && uri.search) fail('삭제 범위 조회에는 추가 설정을 지원하지 않습니다.');
      const targets = selection ? selectionIds(await json(req)) : (entry?.[1] ?? 'finished');
      const plan = historyPlan(db, training, targets, entry?.[2]);
      const etag = '"' + plan.preview.revision + '"';
      if (get || post) {
        res.setHeader('ETag', etag);
        return send(res, 200, plan.preview);
      }
      if (h['if-match'] !== undefined && h['if-match'] !== etag)
        throw new Problem(
          412,
          'history_changed',
          '삭제 대상이 바뀌었습니다. 목록을 확인하고 다시 선택하세요.',
        );
      if (uri.searchParams.get('delete_files') === 'true') return send(res, 200, deleteResults(db, plan));
      const removed = selection
        ? db.removeSelection(plan.rows)
        : bulk
          ? db.clearHistory()
          : db.removeHistory(plan.rows[0].job, entry?.[2]);
      return send(res, 200, { removed });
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
        const fp = hash(value?.composition ? canonical(value) : JSON.stringify(value, Object.keys(value || {}).sort()));
        const prior = key && db.existing(key);
        if (prior) {
          if (prior.fingerprint !== fp)
            throw new Problem(409, 'key_conflict', '같은 요청 키에 다른 설정이 있습니다.');
          return send(res, 202, db.get(String(prior.id)));
        }
        const params = validate(value, db);
        if (training.size() >= 32) throw new Problem(429, 'queue_full', '대기열이 가득 찼습니다.');
        const personal = params.lora_id && training.adapter(params.lora_id);
        const selected = resolveEngine(params);
        if (selected.reason) throw new Problem(503, 'engine_unavailable', selected.reason);
        const model = manifest(params.profile, params.enhancer, params.omni_scale,
          params.edit_method, params.restore_method, selected.id, params.text_model);
        const job: Job = {
          id: id('job'),
          state: 'queued',
          created: Date.now(),
          request: params,
          model: {
            ...model,
            // Keep model.adapter for personal LoRAs and pin the additional Omni file separately.
            ...(personal && model.adapter ? { omni_adapter: model.adapter } : {}),
            ...(personal ? { adapter: { ...personal, scale: params.lora_scale! } } : {}),
            ...(development ? { engine: 'preview', engine_id: 'preview' as const } : {}),
          },
          outputs: [],
        };
        if (params.composition) job.stages = resumeStages(job, db) ?? [];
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
        if (get && match[2] === 'events') return subscribe(res, j);
      }
    }
    throw new Problem(404, 'not_found', '요청한 항목이 없습니다.');
  }
  return server;
}
