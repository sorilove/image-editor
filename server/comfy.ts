import { randomUUID } from 'node:crypto';
import { createReadStream, lstatSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { WebSocket, WebSocketServer } from 'ws';
import { active, hash, pathOf, type Asset, type Job, type Store } from './store.js';
import { limits, Problem } from './policy.js';
import { objectInfo, translateWorkflow, WorkflowError } from './comfy-workflow.js';

type Ticket = {
  id: string;
  job: string;
  number: number;
  client: string;
  owner: string;
  output: string;
  sampler: string;
  decoder: string;
};
type Peer = { socket: WebSocket; owner: string; client: string; token: string };
const validId = /^[a-zA-Z0-9_-]{1,128}$/;
const error = (status: number, message: string): never => {
  throw new Problem(status, 'comfy_error', message);
};
const json = (res: ServerResponse, value: unknown, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
};
async function bytes(req: IncomingMessage, limit: number) {
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) return error(413, '요청이 너무 큽니다.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function payload(req: IncomingMessage) {
  const data = await bytes(req, 512 * 1024);
  try {
    const body = JSON.parse(data.toString());
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {}
  return error(400, 'JSON 객체가 필요합니다.');
}
function file(name: string, db: Store) {
  const id = /^(asset_[a-f0-9]{32})\.png$/.exec(name)?.[1];
  const a = id && db.getAsset(id);
  return a &&
    a.id === id &&
    ['inputs', 'outputs'].includes(a.kind) &&
    lstatSync(pathOf(a), { throwIfNoEntry: false })?.isFile()
    ? a
    : undefined;
}
function images(job: Job) {
  return job.outputs.map((a) => ({ filename: a.id + '.png', type: 'output', subfolder: '' }));
}
const queueItem = (t: Ticket) => [t.number, t.id, {}, { client_id: t.client }, [t.output]];
function failure(t: Ticket, job: Job) {
  return {
    prompt_id: t.id,
    node_id: t.sampler,
    node_type: 'KSampler',
    executed: [],
    exception_message:
      job.error || (job.state === 'cancelled' ? '작업이 취소됐습니다.' : '작업이 중단됐습니다.'),
    exception_type: job.state,
    traceback: [],
  };
}
function historyItem(t: Ticket, job: Job) {
  const ok = job.state === 'succeeded';
  return {
    prompt: queueItem(t),
    outputs: ok ? { [t.output]: { images: images(job) } } : {},
    status: {
      status_str: ok ? 'success' : 'error',
      completed: ok,
      messages: ok
        ? [['execution_success', { prompt_id: t.id }]]
        : [[job.state === 'cancelled' ? 'execution_interrupted' : 'execution_error', failure(t, job)]],
    },
    meta: { [t.output]: { node_id: t.output, display_node: t.output } },
  };
}

// This listener has no worker of its own. Reads share the editor's history,
// while all uploads, submissions and cancellation go through the normal API.
export function comfyServer(db: Store, port: number, fileName: string) {
  const index = new DatabaseSync(fileName);
  index.exec(`CREATE TABLE IF NOT EXISTS prompts(
    number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, job TEXT UNIQUE,
    owner TEXT, client TEXT, sampler TEXT, decoder TEXT, output TEXT);
    CREATE INDEX IF NOT EXISTS by_owner ON prompts(owner, number);`);
  function ticket(key: string, owner: string) {
    return index.prepare('SELECT * FROM prompts WHERE id=? AND owner=?').get(key, owner) as
      Ticket | undefined;
  }
  function pending(owner: string) {
    const rows = [];
    for (const job of db.pending()) {
      const t = index.prepare('SELECT * FROM prompts WHERE job=? AND owner=?').get(job.id, owner) as
        Ticket | undefined;
      if (t) rows.push({ job, t });
    }
    return rows;
  }
  const base = 'http://127.0.0.1:' + port + '/v1/';
  async function upstream(token: string, path: string, init: RequestInit = {}) {
    // Do not forward a credential to a different app that has taken the port.
    const probe = await fetch(base + 'health', { redirect: 'error', signal: AbortSignal.timeout(4000) });
    await probe.body?.cancel();
    if (probe.headers.get('x-atelier-instance') !== db.instance)
      return error(503, '이 편집기의 서버가 아닙니다.');
    const res = await fetch(base + path, {
      redirect: 'error',
      signal: AbortSignal.timeout(55000),
      ...init,
      headers: { ...init.headers, Authorization: 'Bearer ' + token },
    });
    if (!res.ok) return error(res.status, (await res.json()).message || '편집기 요청에 실패했습니다.');
    return res;
  }
  function local(req: IncomingMessage) {
    const host = req.headers.host;
    const origin = req.headers.origin;
    const suffix = ':' + req.socket.localPort;
    return (
      (host === '127.0.0.1' + suffix || host === 'localhost' + suffix) &&
      (!origin || /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin))
    );
  }
  function authorize(req: IncomingMessage, ws = false) {
    const protocol =
      ws && req.headers['sec-websocket-protocol']?.split(/,\s*/).find((v) => v.startsWith('comfyui-auth.'));
    const bearer = req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
    const token = bearer || (protocol && protocol.slice('comfyui-auth.'.length));
    const owner = token && db.agent(token);
    if (!token || !owner) return error(401, '편집기 API 토큰을 확인하세요.');
    return { token, owner };
  }
  const peers = new Set<Peer>();
  const submitting = new Set<string>();
  function send(peer: Peer, type: string, data: object) {
    if (peer.socket.readyState !== WebSocket.OPEN) return;
    if (db.agent(peer.token) !== peer.owner) return peer.socket.close(1008);
    peer.socket.send(JSON.stringify({ type, data }));
  }
  function status(peer: Peer) {
    send(peer, 'status', {
      sid: peer.client,
      status: { exec_info: { queue_remaining: pending(peer.owner).length } },
    });
  }
  async function follow(peer: Peer, t: Ticket) {
    const abort = new AbortController();
    const stop = () => abort.abort();
    peer.socket.once('close', stop);
    let previous = '';
    try {
      const res = await upstream(peer.token, 'jobs/' + t.job + '/events', { signal: abort.signal });
      const stream = createInterface({ input: Readable.fromWeb(res.body as NodeStream<Uint8Array>) });
      const prompt_id = t.id;
      for await (const line of stream) {
        if (!line.startsWith('data: ')) continue;
        const job: Job = JSON.parse(line.slice(6));
        if (job.state === 'queued') continue;
        if (!active(job)) {
          if (job.state === 'succeeded') {
            send(peer, 'executed', { prompt_id, node: t.output, output: { images: images(job) } });
            send(peer, 'execution_success', { prompt_id, timestamp: job.ended });
          } else
            send(
              peer,
              job.state === 'cancelled' ? 'execution_interrupted' : 'execution_error',
              failure(t, job),
            );
          send(peer, 'executing', { prompt_id, node: null });
          status(peer);
          break;
        }
        const p = job.progress;
        const lastStep = p?.event === 'step' && p.steps && p.step === p.steps;
        const node =
          p?.event === 'decoding' || lastStep
            ? t.decoder
            : p?.event === 'saving' || p?.event === 'finalizing'
              ? t.output
              : t.sampler;
        if (!previous) send(peer, 'execution_start', { prompt_id });
        if (node !== previous) send(peer, 'executing', { prompt_id, node, display_node: node });
        previous = node;
        if (p?.steps && !lastStep) send(peer, 'progress', { prompt_id, node, value: p.step, max: p.steps });
        if (p?.strips && p.strip)
          send(peer, 'progress', { prompt_id, node, value: p.strip - 1, max: p.strips, stage: p.stage });
      }
    } catch {
      // The gallery reconnects and reconciles interrupted streams with history.
      if (!abort.signal.aborted) peer.socket.close(1011);
    } finally {
      peer.socket.off('close', stop);
    }
  }
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: 65536,
    handleProtocols: (offered) => (offered.has('comfyui') ? 'comfyui' : false),
  });
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Atelier-Instance', db.instance);
    route(req, res).catch((e) => {
      if (res.headersSent) return res.destroy();
      const message =
        e instanceof Problem || e instanceof WorkflowError
          ? e.message
          : '이미지 편집기 서버와 연결할 수 없습니다.';
      const detail = { type: 'custom_validation_failed', message, details: '' };
      const nodes = e instanceof WorkflowError && e.node ? { [e.node]: { errors: [detail] } } : {};
      json(
        res,
        { error: detail, node_errors: nodes },
        e instanceof Problem ? e.status : e instanceof WorkflowError ? 400 : 503,
      );
    });
  });
  server.on('upgrade', (req, socket, head) => {
    try {
      const url = new URL(req.url!, base);
      if (!local(req) || !['/ws', '/api/ws'].includes(url.pathname)) return socket.destroy();
      const auth = authorize(req, true);
      const client = url.searchParams.get('clientId') || randomUUID();
      if (!validId.test(client)) return socket.destroy();
      sockets.handleUpgrade(req, socket, head, (connection) => {
        const peer = { ...auth, client, socket: connection };
        peers.add(peer);
        connection.on('error', () => connection.terminate());
        connection.once('close', () => peers.delete(peer));
        status(peer);
        for (const { t } of pending(auth.owner)) if (t.client === client) void follow(peer, t);
      });
    } catch {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    }
  });
  server.once('close', () => {
    for (const peer of peers) peer.socket.terminate();
    sockets.close();
    index.close();
  });
  async function route(req: IncomingMessage, res: ServerResponse) {
    if (!local(req)) return error(403, '이 PC의 로컬 주소를 사용하세요.');
    if (req.headers.origin) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    const { token, owner } = authorize(req);
    const url = new URL(req.url!, base);
    const path = url.pathname.replace(/^\/api\//, '/');
    const get = req.method === 'GET',
      post = req.method === 'POST';
    if (get && path === '/system_stats') {
      const health = await (await upstream(token, 'health')).json();
      return json(res, {
        system: { comfyui_version: 'Atelier-' + health.version, os: process.platform },
        devices: [],
        atelier: {
          ready: health.ready,
          simulated: health.simulated,
          engine: 'Qwen Image 2.1',
          presets: { qwen2509: 'turbo', qwen21: 'base' },
        },
      });
    }
    if (get && (path === '/object_info' || path.startsWith('/object_info/'))) {
      const name = path.split('/')[2];
      const loras: { id: string; available: boolean }[] =
        !name || name === 'LoraLoaderModelOnly' ? await (await upstream(token, 'loras')).json() : [];
      const info = objectInfo(loras.filter((a) => a.available).map((a) => a.id));
      return json(res, !name ? info : Object.hasOwn(info, name) ? { [name]: info[name] } : {});
    }
    if (post && path === '/upload/image') {
      const type = req.headers['content-type'] ?? '';
      if (!type.startsWith('multipart/form-data')) return error(415, 'multipart/form-data가 필요합니다.');
      const raw = await bytes(req, limits.max_bytes + 65536);
      const form = await new Response(new Uint8Array(raw), { headers: { 'Content-Type': type } })
        .formData()
        .catch(() => error(400, '업로드 형식을 확인하세요.'));
      const image = form.get('image');
      if (!(image instanceof Blob) || form.getAll('image').length !== 1)
        return error(400, '이미지 한 장이 필요합니다.');
      if (image.size > limits.max_bytes) return error(413, '이미지가 너무 큽니다.');
      const asset: Asset = await (await upstream(token, 'assets', { method: 'POST', body: image })).json();
      return json(res, { name: asset.id + '.png', subfolder: '', type: 'input' });
    }
    if (get && path === '/view') {
      const a = file(url.searchParams.get('filename') ?? '', db);
      const type = url.searchParams.get('type') || 'output';
      if (!a || url.searchParams.get('subfolder') || a.kind !== type + 's')
        return error(404, '이미지를 찾을 수 없습니다.');
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return pipeline(createReadStream(pathOf(a)), res);
    }
    if (post && path === '/prompt') {
      const body = await payload(req);
      const client = body.client_id ?? randomUUID();
      const id = body.prompt_id ?? randomUUID();
      if (typeof client !== 'string' || !validId.test(client) || typeof id !== 'string' || !validId.test(id))
        return error(400, 'client_id와 prompt_id를 확인하세요.');
      const mapping = translateWorkflow(body.prompt, (key) => file(key, db));
      if (submitting.has(id) || index.prepare('SELECT 1 FROM prompts WHERE id=?').get(id))
        return error(409, '이미 사용한 prompt_id입니다.');
      submitting.add(id);
      try {
        const job: Job = await (
          await upstream(token, 'jobs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'comfy.' + hash(id) },
            body: JSON.stringify(mapping.request),
          })
        ).json();
        const { sampler, decoder, output } = mapping;
        const row = index
          .prepare('INSERT INTO prompts(id,job,owner,client,sampler,decoder,output) VALUES(?,?,?,?,?,?,?)')
          .run(id, job.id, owner, client, sampler, decoder, output);
        const t = {
          id,
          job: job.id,
          client,
          owner,
          sampler,
          decoder,
          output,
          number: Number(row.lastInsertRowid),
        };
        for (const peer of peers)
          if (peer.client === client && peer.owner === owner) {
            status(peer);
            void follow(peer, t);
          }
        return json(res, {
          prompt_id: id,
          number: t.number,
          node_errors: {},
          atelier: {
            engine_id: job.model.engine_id,
            profile: job.request.profile,
            seed: job.request.seed,
            steps: job.model.steps,
            cfg: job.model.cfg,
          },
        });
      } finally {
        submitting.delete(id);
      }
    }
    if (get && (path === '/prompt' || path === '/queue')) {
      const tasks = pending(owner);
      if (path === '/prompt') return json(res, { exec_info: { queue_remaining: tasks.length } });
      return json(res, {
        queue_running: tasks.filter(({ job }) => job.state !== 'queued').map(({ t }) => queueItem(t)),
        queue_pending: tasks.filter(({ job }) => job.state === 'queued').map(({ t }) => queueItem(t)),
      });
    }
    if (get && (path === '/history' || path.startsWith('/history/'))) {
      const id = path.slice('/history/'.length);
      const limit = Math.trunc(Math.max(1, Math.min(Number(url.searchParams.get('max_items')) || 100, 400)));
      const tickets = id
        ? [ticket(id, owner)]
        : (index
            .prepare('SELECT * FROM prompts WHERE owner=? ORDER BY number DESC LIMIT ?')
            .all(owner, limit) as Ticket[]);
      const history: Record<string, unknown> = Object.create(null);
      for (const t of tickets)
        if (t) {
          const job = db.historyEntry(t.job);
          if (job && !active(job)) history[t.id] = historyItem(t, job);
        }
      return json(res, history);
    }
    if (post && (path === '/interrupt' || path === '/queue')) {
      const body =
        path === '/queue' || req.headers['transfer-encoding'] || Number(req.headers['content-length'])
          ? await payload(req)
          : {};
      for (const { job, t } of pending(owner)) {
        const stop =
          path === '/interrupt'
            ? job.state === 'running' && (!body.prompt_id || body.prompt_id === t.id)
            : job.state === 'queued' &&
              (body.clear === true || (Array.isArray(body.delete) && body.delete.includes(t.id)));
        if (stop)
          await (await upstream(token, 'jobs/' + job.id + '/cancel', { method: 'POST' })).body?.cancel();
      }
      return json(res, {});
    }
    return error(404, '지원하지 않는 ComfyUI 요청입니다.');
  }
  return Object.assign(server, {
    shutdown() {
      for (const peer of peers) peer.socket.terminate();
      server.close();
      server.closeAllConnections();
    },
  });
}
