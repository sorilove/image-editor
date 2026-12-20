import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { get } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import type { AddressInfo } from 'node:net';
import type { Job } from '../server/store.js';
import { describeEdit, type Plans } from '../dashboard/edit-plan.js';
import { apiAddresses } from '../server/guide.js';

const temp = mkdtempSync(join(tmpdir(), 'atelier-test-'));
process.env.ATELIER_DEV = '1';
process.env.ATELIER_DEV_DATA = temp;
process.env.ATELIER_DATA = join(temp, 'must-not-use');
delete process.env.ATELIER_OMNI_ENHANCER;
const { Store, root, data, id, pathOf } = await import('../server/store.js');
const { folderCommand, outputLocation } = await import('../server/output-folder.js');
const { Queue } = await import('../server/queue.js');
const { application } = await import('../server/http.js');
const { runtimeErrors, reason, defaultEnhancer, missingQuotes } = await import('../server/policy.js');
// Start from the previous jobs schema, before the history index existed.
const legacy = new DatabaseSync(join(temp, 'jobs.sqlite'));
legacy.exec(
  'CREATE TABLE jobs(id TEXT PRIMARY KEY, state TEXT NOT NULL, json TEXT NOT NULL, idem TEXT UNIQUE, fingerprint TEXT)',
);
const oldIds = [id('job'), id('job')];
for (const key of oldIds)
  legacy
    .prepare('INSERT INTO jobs VALUES(?,?,?,NULL,NULL)')
    .run(
      key,
      'failed',
      JSON.stringify({ id: key, state: 'failed', created: 1, request: { prompt: '이전 작업' }, outputs: [] }),
    );
legacy.close();
const db = new Store(),
  fixture = join(root, 'tests/fixture.py'),
  queue = new Queue(db, fixture, 1000);
const opened: (string | undefined)[] = [];
const server = application(db, queue, async (file) => {
  opened.push(file);
});
let endpoint = '';
const key = db.issue('test');
const auth = { Authorization: 'Bearer ' + key.token };
const call = (url: string, init: RequestInit = {}) =>
  fetch(endpoint + url, { ...init, headers: { ...auth, ...init.headers } });
const submit = (obj: unknown, idem?: string) =>
  call('jobs', {
    method: 'POST',
    body: JSON.stringify(obj),
    headers: { 'Content-Type': 'application/json', ...(idem ? { 'Idempotency-Key': idem } : {}) },
  });
const cancel = (id: string) => call('jobs/' + id + '/cancel', { method: 'POST' });
const request = { prompt: '  한글 간판 “봄날”  ', width: 512, height: 512, seed: 42 };
const done = async (job: Job) => {
  const res = await call('jobs/' + job.id + '/events');
  assert.equal(res.status, 200);
  const events = (await res.text())
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)) as Job);
  return events;
};
before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/';
  queue.start();
});
after(async () => {
  server.close();
  server.closeAllConnections();
  await queue.shutdown();
  db.db.close();
  rmSync(temp, { recursive: true, force: true });
});
test('an upgrade preserves old job order and never imports deleted history twice', () => {
  assert.deepEqual(
    db.list().map((j) => j.id),
    [oldIds[1], oldIds[0]],
  );
  db.removeHistory(db.historyEntry(oldIds[1])!);
  const reopened = new Store();
  try {
    assert.equal(reopened.instance, db.instance);
    assert.deepEqual(
      reopened.list().map((j) => j.id),
      [oldIds[0]],
    );
    assert.ok(reopened.get(oldIds[1]));
  } finally {
    reopened.db.close();
  }
});
test('guide orders usable interface addresses by network, ignoring duplicates and link-local entries', () => {
  const addr = (address: string, internal = false) => ({ address, internal });
  const addresses = apiAddresses(4321, {
    'vEthernet (WSL)': [addr('172.25.8.1')],
    'Wi-Fi': [addr('192.168.0.11'), addr('169.254.1.2'), addr('fe80::1'), addr('::1', true)],
    '이더넷 2': [addr('10.0.0.2'), addr('192.168.0.11')],
    enp3s0: [addr('10.0.0.2'), addr('127.0.0.2'), addr('0.0.0.0')],
    Tailscale: [addr('fd7a:115c:a1e0::99'), addr('100.80.0.1')],
    hidden: [addr('10.0.0.4', true), addr('bad\nvalue'), addr('::')],
  });
  assert.deepEqual(
    addresses.map((a) => a.label),
    ['로컬호스트', '테일스케일', '테일스케일', '이더넷', '이더넷', '기타'],
  );
  assert.deepEqual(
    addresses.map((a) => a.url),
    ['127.0.0.1', '100.80.0.1', '[fd7a:115c:a1e0::99]', '10.0.0.2', '192.168.0.11', '172.25.8.1'].map(
      (host) => 'http://' + host + ':4321/v1',
    ),
  );
  assert.deepEqual(apiAddresses(4321, {}), [addresses[0]]);
});
function dashboardCookie(origin: string) {
  return new Promise<string>((resolve, reject) => {
    const headers = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
    get(origin, { headers }, (res) => {
      res.resume();
      resolve(res.headers['set-cookie']?.[0].split(';')[0] ?? '');
    }).on('error', reject);
  });
}
test('dashboard-only guide and MD download share the server probe and never contain tokens', async () => {
  const origin = new URL(endpoint).origin;
  const probe = await fetch(endpoint + 'health');
  assert.equal(probe.status, 401);
  assert.equal(probe.headers.get('X-Atelier-Instance'), db.instance);
  assert.match(db.instance, /^[a-f0-9]{32}$/);
  const cookie = await dashboardCookie(origin);
  assert.ok(cookie);
  const session = { headers: { cookie } };
  const url = endpoint + 'agent-guide';
  for (const suffix of ['', '?download']) {
    assert.equal((await fetch(url + suffix)).status, 401);
    assert.equal((await call('agent-guide' + suffix)).status, 403);
    assert.equal(
      (await fetch(url + suffix, { headers: { cookie, Origin: 'https://example.org' } })).status,
      403,
    );
  }
  const { markdown, addresses } = await (await fetch(url, session)).json();
  assert.equal(addresses[0].url, origin + '/v1');
  let position = -1;
  for (const { url } of addresses) {
    const next = markdown.indexOf(url);
    assert.ok(next > position);
    position = next;
  }
  assert.ok(markdown.includes(db.instance));
  const authenticated = await call('health');
  assert.equal(authenticated.status, 200);
  assert.equal(authenticated.headers.get('X-Atelier-Instance'), db.instance);
  assert.equal((await authenticated.json()).ok, true);
  assert.match(markdown, /로컬호스트.*테일스케일.*이더넷.*기타/);
  assert.match(markdown, /토큰 없이.*health/);
  assert.match(markdown, /X-Atelier-Instance/);
  assert.match(markdown, /## 6\. LoRA/);
  assert.doesNotMatch(markdown, /atl_[a-zA-Z0-9_-]{43}|atelier-addresses/);
  assert.ok(!markdown.includes(cookie));
  const file = await fetch(url + '?download', session);
  assert.equal(file.headers.get('cache-control'), 'no-store');
  assert.match(file.headers.get('content-type')!, /^text\/markdown/);
  assert.match(file.headers.get('content-disposition')!, /attachment.*\.md"/);
  assert.equal(await file.text(), markdown);
  const generic = await (await fetch(origin + '/api-guide.md')).text();
  assert.ok(!generic.includes(db.instance));
  const comfy = await (await fetch(origin + '/COMFYUI-API.ko.md')).text();
  assert.match(comfy, /ai-pose-gallery-kr/);
  assert.doesNotMatch(comfy, /atl_[a-zA-Z0-9_-]{43}/);
  for (const { url } of addresses.slice(1)) assert.ok(!generic.includes(url));
});
test('Omni Turbo profiles use base, pin distinct accelerators, and keep prompt enhancement separate', async () => {
  const { profiles } = await (await call('capabilities')).json();
  const omni = profiles.find((p: any) => p.profile === 'omni');
  const files = new Set<string>();
  for (const steps of [8, 4]) {
    const profile = 'omni-turbo-' + steps;
    const spec = profiles.find((p: any) => p.profile === profile);
    assert.equal(spec.repo, omni.repo);
    assert.deepEqual(spec.adapter, omni.adapter);
    assert.equal(spec.turbo_adapter.scale, 1);
    assert.match(spec.turbo_adapter.sha256, /^[0-9a-f]{64}$/);
    files.add(spec.turbo_adapter.sha256);
    assert.deepEqual([spec.steps, spec.cfg, spec.negative_prompt, spec.sigma_shift_terminal], [steps, 1, null, null]);
    const job = await (await submit({ ...request, profile, omni_scale: 0.6, prompt_mode: 'enhance' })).json();
    assert.equal(job.request.enhancer, 'heretic');
    assert.equal(job.model.adapter.scale, 0.6);
    assert.deepEqual(job.model.turbo_adapter, spec.turbo_adapter);
    const res = (await done(job)).at(-1)!;
    assert.equal(res.state, 'succeeded');
    assert.equal(res.metrics!.turbo_scale, 1);
    assert.equal(res.enhancement?.id, 'heretic');
    assert.equal((await submit({ ...request, profile, turbo_scale: 0.2 })).status, 400);
  }
  assert.equal(files.size, 2);
  assert.equal(omni.steps, 35);
  assert.equal(omni.cfg, 5);
  assert.equal(omni.turbo_adapter, null);
  assert.equal((await submit({ ...request, profile: 'omni-turbo-6' })).status, 400);
});
test('loopback, token revocation and cross-site boundaries', async () => {
  assert.equal((await fetch(endpoint + 'health')).status, 401);
  assert.equal(data, temp);
  const health = await (await call('health')).json();
  assert.equal(health.ready, true);
  assert.equal(health.simulated, true);
  const cap = await (await call('capabilities')).json();
  assert.equal(cap.simulated, true);
  assert.equal(cap.default_engine, 'auto');
  assert.deepEqual(cap.engines, []);
  assert.equal(health.loaded_engine === null || health.loaded_engine === 'preview', true);
  assert.ok(cap.profiles.every((p: any) => p.engine === 'preview' && !p.tested.length));
  assert.equal((await call('health', { headers: { Origin: 'https://example.org' } })).status, 403);
  assert.equal((await call('tokens')).status, 403);
  const agent = db.issue('ephemeral');
  assert.ok(db.revoke(agent.id));
  assert.equal((await call('jobs', { headers: { Authorization: 'Bearer ' + agent.token } })).status, 401);
  assert.ok(!JSON.stringify(db.tokens()).includes(key.token));
});
test('strict options, damaged images, external paths and per-model failure', async () => {
  for (const engine of ['pytorch', 'mlx']) {
    const result = await submit({ ...request, engine });
    assert.equal(result.status, 503);
    assert.equal((await result.json()).error, 'engine_unavailable');
  }
  for (const patch of [
    { engine: 'cuda' },
    { engine: null },
    { engine: ['auto'] },
    { width: 513 },
    { height: 4096 },
    { strength: 0 },
    { strength: 0.7 },
    { count: 5 },
    { seed: -1 },
    { profile: 'unknown' },
    { enhancer: 'auto' },
    { mode: 'enhance', enhancer: 'strange' },
    { mode: 'enhance', enhancer: 'heretic', profile: 'base' },
    { prompt_mode: 'enhance', enhancer: 'heretic' },
    { source_job_id: 'job_' + 'a'.repeat(32) },
    { mode: 'enhance', source_job_id: 'x' },
    { prompt: ' ' },
    { url: 'https://example.org' },
    { mask: 'x' },
    { mode: 'edit', references: ['/tmp/a.png'] },
    { mode: 'edit', references: Array(11).fill('asset_a') },
    { mode: 'edit', references: ['https://example.org/image.png'] },
  ])
    assert.equal((await submit({ ...request, ...patch })).status, 400);
  assert.equal(
    (
      await call('assets', {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: 'not an image',
      })
    ).status,
    422,
  );
  assert.equal((await call('assets', { method: 'POST', body: 'not an image' })).status, 415);
  runtimeErrors.omni = 'missing';
  try {
    const result = await submit({ ...request, profile: 'omni' });
    assert.equal(result.status, 503);
    assert.equal((await result.json()).error, 'profile_unavailable');
    const profiles = (await (await call('capabilities')).json()).profiles;
    assert.ok(profiles.find((x: any) => x.profile === 'turbo').available);
    assert.equal(profiles.find((x: any) => x.profile === 'omni').available, false);
  } finally {
    delete runtimeErrors.omni;
  }
});
test('GPU memory saver is optional, per job and never reported as real offloading in preview', async () => {
  const caps = await (await call('capabilities')).json();
  assert.equal(caps.gpu_memory_saver, true);
  for (const mode of ['auto', 'memory', 'speed', 'invalid', false, null]) {
    assert.equal((await submit({ ...request, gpu_memory_mode: mode })).status, 400);
  }
  assert.equal((await submit({ ...request, gpu_memory_mode: 'auto', gpu_memory_saver: true })).status, 400);
  for (const value of ['true', 1, null, {}]) {
    assert.equal((await submit({ ...request, gpu_memory_saver: value })).status, 400);
  }
  for (const enabled of [true, false]) {
    const queued = await submit({ ...request, gpu_memory_saver: enabled });
    assert.equal(queued.status, 202);
    const result = (await done(await queued.json())).at(-1)!;
    assert.equal(result.state, 'succeeded');
    assert.equal(!!result.request.gpu_memory_saver, enabled);
    assert.equal(result.metrics?.offload_bytes, undefined);
    assert.equal(result.outputs[0].seed, request.seed);
  }
});
test('high reference sizes are edit-only and independent of work and output dimensions', async () => {
  const caps = await (await call('capabilities')).json();
  assert.deepEqual(caps.reference_size.choices, ['auto', 512, 768, 1024, 1280, 1536, 2048]);
  const src = (await done(await (await submit(request)).json())).at(-1)!.outputs[0];
  const base = { mode: 'edit', prompt: 'red awning', references: [src.id] };
  for (const reference_size of [1280, 1536, 2048]) {
    const res = await submit({ ...base, reference_size, edit_size: 'quality' });
    assert.equal(res.status, 202);
    const job = (await done(await res.json())).at(-1)!;
    assert.equal(job.state, 'succeeded', job.error);
    assert.equal(job.request.reference_size, reference_size);
    assert.equal(job.metrics?.reference_size, reference_size);
    assert.deepEqual([job.metrics?.work_width, job.metrics?.work_height], [1024, 1024]);
    assert.deepEqual([job.outputs[0].width, job.outputs[0].height], [src.width, src.height]);
  }
  const manual = await submit({ ...base, width: 512, height: 384, reference_size: 2048 });
  const result = (await done(await manual.json())).at(-1)!;
  assert.equal(result.metrics?.reference_size, 2048);
  assert.deepEqual([result.outputs[0].width, result.outputs[0].height], [512, 384]);
  for (const reference_size of [1152, 1600, 4096, '2048'])
    assert.equal((await submit({ ...base, reference_size })).status, 400);
  assert.equal((await submit({ ...request, reference_size: 1280 })).status, 400);
});
test('default edits read each original, keep explicit output dimensions and enable RAM savings', async () => {
  const input = async (width: number, height: number) =>
    (await done(await (await submit({ ...request, width, height })).json())).at(-1)!.outputs[0];
  const a = await input(320, 672), b = await input(640, 640);
  const edit = { mode: 'edit', prompt: 'cup', references: [a.id, b.id] };
  const job = (await done(await (await submit(edit)).json())).at(-1)!;
  assert.equal(job.state, 'succeeded', job.error);
  assert.equal(job.request.gpu_memory_saver, true);
  assert.equal(job.request.reference_size, 'auto');
  assert.equal(job.request.edit_size ?? 'off', 'off');
  assert.deepEqual(job.metrics?.reference_dimensions, [{ width: 320, height: 672 }, { width: 640, height: 640 }]);
  assert.deepEqual([job.outputs[0].width, job.outputs[0].height], [1024, 1024]);
  const switched = (await done(await (await submit({ ...edit, edit_size: 'fast', gpu_memory_saver: false })).json())).at(-1)!;
  assert.equal(switched.request.gpu_memory_saver, false);
  assert.deepEqual(switched.metrics?.reference_dimensions, job.metrics?.reference_dimensions);
  assert.equal(switched.metrics?.work_width, 352);
});
test('opted-in auto edits restore the original by default and report actual PNG dimensions', async () => {
  const src = (await done(await (await submit({ ...request, width: 320, height: 672 })).json())).at(-1)!;
  const base = { mode: 'edit', prompt: 'red mug', references: [src.outputs[0].id] };
  const caps = await (await call('capabilities')).json();
  assert.deepEqual(caps.edit_methods, ['lanczos', 'pad', 'ai']);
  assert.equal(caps.upscaler.id, 'realesr-general-x4v3');
  for (const bad of [
    { ...base, edit_size: 'huge' },
    { ...base, restore_size: 1 },
    { ...base, restore_method: 'unknown' },
    { ...base, restore_method: 'ai', edit_size: 'off' },
    { ...base, restore_method: 'ai', restore_size: false },
    { ...base, restore_method: 'ai', edit_method: 'pad' },
    { ...request, restore_method: 'ai' },
    { ...base, edit_size: 'off', restore_size: true },
    { ...base, edit_method: 'invented' },
    { ...base, edit_method: 'ai', edit_size: 'off' },
    { ...request, edit_method: 'pad' },
    { ...request, edit_size: 'auto' },
  ]) assert.equal((await submit(bad)).status, 400);
  const run = async (opts: object) => {
    const job = (await done(await (await submit({ ...base, ...opts })).json())).at(-1)!;
    assert.equal(job.state, 'succeeded');
    const out = job.outputs[0];
    const png = Buffer.from(await (await call('assets/' + out.id)).arrayBuffer());
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [out.width, out.height]);
    return job;
  };
  const auto = await run({ edit_size: 'auto' });
  assert.equal(auto.request.edit_method, 'lanczos');
  assert.equal(auto.request.edit_size, 'auto');
  assert.equal(auto.request.restore_size, true);
  assert.equal(auto.request.restore_method, 'lanczos');
  assert.deepEqual([auto.outputs[0].width, auto.outputs[0].height], [320, 672]);
  const fast = await run({ edit_size: 'fast', restore_size: false });
  assert.equal(fast.metrics?.work_width, 352);
  assert.equal(fast.metrics?.work_height, 736);
  assert.deepEqual([fast.outputs[0].width, fast.outputs[0].height], [350, 736]);
  const pad = await run({ edit_size: 'fast', edit_method: 'pad', restore_size: false });
  assert.deepEqual([pad.outputs[0].width, pad.outputs[0].height], [320, 672]);
  assert.deepEqual([pad.metrics?.content_width, pad.metrics?.content_height], [320, 672]);
  const ai = await run({ edit_size: 'fast', edit_method: 'ai', restore_size: true });
  assert.equal(ai.metrics?.edit_method, 'ai');
  assert.equal(ai.metrics?.upscale_sha256, null); // The preview must not claim real inference.
  assert.deepEqual([ai.outputs[0].width, ai.outputs[0].height], [320, 672]);
  const manual = await run({ width: 512, height: 384 });
  assert.equal(manual.metrics?.work_width, undefined);
  assert.deepEqual([manual.outputs[0].width, manual.outputs[0].height], [512, 384]);
  const restarted = await run({ prompt: 'simulate low memory', seed: 17, edit_size: 'balanced' });
  assert.equal(restarted.outputs.length, 1);
  assert.equal(restarted.metrics?.memory_reloaded, true);
  assert.equal(restarted.outputs[0].seed, 17);
  assert.equal(restarted.request.prompt, 'simulate low memory');
  assert.equal(restarted.metrics?.work_height, 1120);
});
test('the plan matches the unpadded edit and shows conditional AI restoration without loading a model', async () => {
  const original = (await done(await (await submit({ ...request, width: 1024, height: 768 })).json())).at(-1)!.outputs[0];
  const path = 'assets/' + original.id + '/edit-plans';
  assert.equal((await fetch(endpoint + path)).status, 401);
  assert.equal((await call('assets/' + id('asset') + '/edit-plans')).status, 404);
  const table = await (await call(path)).json() as Plans;
  const opts = {
    preset: 'fast' as const, method: 'lanczos' as const, restore: true, aiRestore: true,
    multiple: false, masked: true, simulated: false, width: 512, height: 512,
  };
  const plan = describeEdit(original, table, opts);
  assert.deepEqual(plan.reference, { side: 'auto', width: 1024, height: 768 });
  assert.deepEqual(describeEdit({ width: 641, height: 500 }, undefined, { ...opts, preset: 'off' }).reference,
    { side: 'auto', width: 672, height: 512 });
  for (const referenceSize of [1280, 1536, 2048] as const) {
    const high = describeEdit(original, table, { ...opts, referenceSize });
    assert.equal(high.reference?.side, referenceSize);
    assert.deepEqual(high.steps, plan.steps);
  }
  assert.deepEqual(plan.steps.map(([, w, h]) => [w, h]), [
    [1024, 768], [576, 432], [576, 448], [576, 432], [2304, 1728], [1024, 768],
  ]);
  assert.equal(table.fast.pad, null);
  assert.ok(describeEdit(original, table, { ...opts, method: 'pad' }).error);
  assert.deepEqual(describeEdit(original, table, { ...opts, restore: false }).steps.at(-1)?.slice(1), [576, 432]);
  assert.equal(describeEdit(original, table, { ...opts, preset: 'quality' }).mayRestore, false);
  assert.equal(describeEdit(original, table, { ...opts, preset: 'auto', multiple: true }).label, '자동 예상 · 512 기준');
  const run = await submit({ mode: 'edit', prompt: 'red', references: [original.id], edit_size: 'fast',
    restore_method: 'ai', count: 2 });
  assert.equal(run.status, 202);
  const result = (await done(await run.json())).at(-1)!;
  assert.equal(result.state, 'succeeded');
  assert.equal(result.request.restore_method, 'ai');
  assert.equal(result.metrics?.restore_sha256, null);
  assert.equal(result.metrics?.restore_count, 0);
  for (const key of ['content_width', 'content_height', 'work_width', 'work_height'] as const)
    assert.equal(result.metrics?.[key], table.fast.lanczos![key]);
  assert.deepEqual(result.outputs.map(pic => [pic.width, pic.height]), [[1024, 768], [1024, 768]]);
});

test('idempotency, stable prompt, PNG reuse, SSE and one running job', async () => {
  const r = await submit({ ...request, count: 2 }, 'one');
  assert.equal(r.status, 202);
  const a: Job = await r.json();
  assert.equal((await (await submit({ count: 2, ...request }, 'one')).json()).id, a.id);
  assert.equal((await submit(request, 'one')).status, 409);
  const b: Job = await (await submit(request)).json();
  assert.equal(db.get(a.id)?.state, 'running');
  assert.equal(db.get(b.id)?.state, 'queued');
  assert.equal((await (await cancel(b.id)).json()).state, 'cancelled');
  const events = await done(a);
  assert.ok(events.some((e) => e.progress?.step === 0 && e.progress.event === 'step'));
  assert.ok(events.some((e) => e.progress?.step === 1));
  for (const index of [0, 1]) {
    const phases = events.map((e) => e.progress).filter((p) => p?.index === index);
    assert.deepEqual(phases.slice(-5), [
      { event: 'step', index, step: 2, steps: 2 },
      { event: 'decoding', index, stage: 'base', strip: 1, strips: 1 },
      { event: 'decoding', index, stage: 'detail', strip: 1, strips: 1 },
      { event: 'finalizing', index },
      { event: 'saving', index },
    ]);
  }
  const j = events.at(-1)!;
  assert.equal(j.state, 'succeeded');
  assert.equal(j.model.engine, 'preview');
  assert.equal(j.model.engine_id, 'preview');
  assert.equal(j.request.engine, 'auto');
  assert.equal(j.applied_prompt, request.prompt);
  assert.deepEqual(
    j.outputs.map((o) => o.seed),
    [42, 43],
  );
  const blob = await (await call('assets/' + j.outputs[0].id)).blob();
  assert.equal(blob.type, 'image/png');
  const asset = await (await call('assets', { method: 'POST', body: blob })).json();
  const edit = await (
    await submit({
      ...request,
      mode: 'edit',
      references: [asset.id, j.outputs[1].id],
      mask: j.outputs[0].id,
    })
  ).json();
  assert.deepEqual(edit.request.references, [asset.id, j.outputs[1].id]);
  const edited = await done(edit);
  assert.equal(edited.at(-1)?.state, 'succeeded');
  assert.ok(edited.some((event) => event.progress?.stage === 'detail' && event.state === 'running'));
  assert.equal(edited.at(-2)?.progress?.event, 'saving');
});
test('Omni picks Heretic only for rewrites, keeps the pinned version and records preview provenance', async () => {
  const { profiles } = await (await call('capabilities')).json();
  const omni = profiles.find((p: any) => p.profile === 'omni');
  assert.equal(omni.default_enhancer, 'heretic');
  assert.deepEqual(
    omni.enhancers.map((x: any) => x.id),
    ['heretic', 'builtin'],
  );
  assert.ok(omni.enhancers[0].available);
  const args = { ...request, profile: 'omni', mode: 'enhance' };
  const job: Job = await (await submit(args, 'preview')).json();
  assert.equal(job.model.enhancer?.sha256, omni.enhancers[0].sha256);
  assert.equal(job.request.enhancer, 'heretic');
  assert.equal((await (await submit(args, 'preview')).json()).id, job.id);
  assert.equal((await submit({ ...args, enhancer: 'builtin' }, 'preview')).status, 409);
  const events = await done(job);
  const preview = events.at(-1)!;
  assert.ok(
    events.every((e) => !['step', 'decoding', 'finalizing', 'saving'].includes(e.progress?.event ?? '')),
  );
  assert.equal(preview.enhancement?.id, 'heretic');
  assert.equal(preview.enhancement?.layers, 59);
  assert.deepEqual(preview.enhancement?.missing_quotes, []);
  assert.equal(preview.enhancement?.translation_ko, '모의 번역 · ' + request.prompt);
  assert.ok(events.some((e) => e.progress?.event === 'translating'));
  assert.equal(preview.applied_prompt, 'heretic ' + request.prompt);
  assert.deepEqual(preview.outputs, []);
  const direct = { ...request, profile: 'omni', prompt: preview.applied_prompt, source_job_id: job.id };
  assert.equal((await submit({ ...direct, profile: 'base' })).status, 400);
  assert.equal((await submit({ ...direct, prompt_mode: 'enhance' })).status, 400);
  const generated = (await done(await (await submit(direct)).json())).at(-1)!;
  assert.equal(generated.applied_prompt, preview.applied_prompt);
  assert.equal(generated.request.source_job_id, job.id);
  assert.equal(generated.enhancement, undefined);
  assert.equal(generated.model.enhancer, undefined);
  const refs = [generated.outputs[0].id];
  assert.equal((await submit({ ...direct, mode: 'edit', references: refs })).status, 400);
  const edit = {
    ...request,
    profile: 'omni',
    mode: 'edit',
    prompt_mode: 'enhance',
    references: refs,
    transparent: true,
    count: 2,
    mask: refs[0],
    enhancer: 'auto',
  };
  const twice = await done(await (await submit(edit)).json());
  const output = twice.at(-1)!;
  assert.equal(output.enhancement?.id, 'heretic');
  assert.equal(output.enhancement?.prompt, 'heretic ' + request.prompt);
  assert.equal(output.enhancement?.translation_ko, preview.enhancement?.translation_ko);
  assert.equal(output.outputs.length, 2);
  assert.equal(output.applied_prompt, 'transparent ' + output.enhancement?.prompt);
  assert.equal(output.request.prompt, request.prompt);
});

test('builtin override, rollback and failure are scoped to enhancement', async () => {
  const args = { ...request, mode: 'enhance' };
  for (const profile of ['base', 'turbo', 'omni']) {
    const r = { ...args, profile, ...(profile === 'omni' ? { enhancer: 'builtin' } : {}) };
    const result = (await done(await (await submit(r)).json())).at(-1)!;
    assert.equal(result.enhancement?.id, 'builtin');
    assert.equal(result.enhancement?.translation_ko, '모의 번역 · ' + request.prompt);
    assert.equal(result.enhancement?.layers, 0);
  }
  const failed = (
    await done(
      await (
        await submit({
          ...request,
          profile: 'omni',
          prompt_mode: 'enhance',
          prompt: 'simulate enhancer failure',
        })
      ).json(),
    )
  ).at(-1)!;
  assert.equal(failed.state, 'failed');
  assert.match(failed.error!, /문장/);
  assert.equal(reason('omni'), null);
  const next = (await done(await (await submit({ ...request, profile: 'omni' })).json())).at(-1)!;
  assert.equal(next.state, 'succeeded');
  assert.equal(next.applied_prompt, request.prompt);
  process.env.ATELIER_OMNI_ENHANCER = 'builtin';
  try {
    assert.equal(defaultEnhancer('omni'), 'builtin');
  } finally {
    delete process.env.ATELIER_OMNI_ENHANCER;
  }
});

test('literal checks surface changed Korean quotes without treating them as refusals', () => {
  assert.deepEqual(missingQuotes('간판은 “자유”, 아래에는 "봄날"과 “자유”', 'Sign "自由" and 봄날'), [
    '자유',
  ]);
  assert.deepEqual(missingQuotes('원문 그대로', 'a description'), []);
});

test('a queued job cannot silently switch to a different adapter revision', async () => {
  const first = await (await submit(request)).json();
  const queued: Job = await (await submit({ ...request, profile: 'omni', mode: 'enhance' })).json();
  const stale = db.get(queued.id)!;
  assert.equal(stale.state, 'queued');
  stale.model.enhancer!.revision = 'outdated';
  db.update(stale);
  const last = (await done(queued)).at(-1)!;
  assert.equal(db.get(first.id)?.state, 'succeeded');
  assert.equal(last.state, 'failed');
  assert.match(last.error!, /버전/);
  assert.equal(reason('omni'), null);
});

test('delete one history picture without losing siblings, the PNG or idempotent job details', async () => {
  const params = { ...request, count: 3 };
  const result = (await done(await (await submit(params, 'history-pictures')).json())).at(-1)!;
  const [a, b, c] = result.outputs;
  const path = 'history/' + result.id;
  const remove = (url: string) => call(url, { method: 'DELETE' });
  assert.equal((await fetch(endpoint + path, { method: 'DELETE' })).status, 401);
  assert.equal((await remove(path + '?output=' + a.id)).status, 400);
  assert.equal((await remove(path + '/outputs/' + id('asset'))).status, 404);
  assert.deepEqual(await (await remove(path + '/outputs/' + b.id)).json(), { removed: 1 });
  assert.equal((await remove(path + '/outputs/' + b.id)).status, 404);
  assert.deepEqual((await (await call('jobs?limit=1')).json()).jobs[0].outputs, [a, c]);
  assert.equal((await call('assets/' + b.id)).status, 200);
  assert.deepEqual((await (await submit(params, 'history-pictures')).json()).outputs, [a, b, c]);
  const reopened = new Store();
  try {
    assert.deepEqual(reopened.list(1)[0].outputs, [a, c]);
  } finally {
    reopened.db.close();
  }
  assert.equal((await remove(path + '/outputs/' + a.id)).status, 200);
  assert.equal((await remove(path + '/outputs/' + c.id)).status, 200);
  assert.equal((await remove(path)).status, 404);
  assert.ok(!db.list().some((j) => j.id === result.id));
  const edit = await (await submit({ ...request, mode: 'edit', references: [b.id] })).json();
  assert.equal((await done(edit)).at(-1)?.state, 'succeeded');
  assert.equal((await remove('history/' + edit.id)).status, 200);
});

test('clear all history pages, keeping active jobs and future completions', async () => {
  const old = db.list(1)[0];
  for (let i = 0; i < 102; i++) db.add({ ...old, id: id('job'), state: 'failed', outputs: [] }, null, '');
  const expected = db.list(1000).length;
  const running = await (await submit(request)).json();
  const queued = await (await submit(request)).json();
  const del = (key: string) => call('history/' + key, { method: 'DELETE' });
  for (const j of [running, queued]) assert.equal((await del(j.id)).status, 409);
  assert.equal((await del('finished?limit=1')).status, 400);
  assert.deepEqual(await (await del('finished')).json(), { removed: expected });
  assert.deepEqual(
    db.list().map((j) => j.id),
    [queued.id, running.id],
  );
  assert.equal((await done(queued)).at(-1)?.state, 'succeeded');
  const reopened = new Store();
  try {
    assert.deepEqual(
      reopened.list().map((j) => j.id),
      [queued.id, running.id],
    );
  } finally {
    reopened.db.close();
  }
});

const purge = (path: string, tag?: string) =>
  call('history/' + path + '?delete_files=true', {
    method: 'DELETE',
    headers: tag ? { 'If-Match': tag } : {},
  });
test('only the local dashboard can reveal an output, never a supplied path or uploaded input', async () => {
  const origin = new URL(endpoint).origin;
  const cookie = await dashboardCookie(origin);
  const path = 'output-folder/open';
  const reveal = (value: unknown, from = origin) =>
    fetch(endpoint + path, {
      method: 'POST',
      headers: { cookie, Origin: from, 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    });
  assert.equal((await call(path, { method: 'POST' })).status, 403);
  assert.equal((await reveal({}, 'https://example.org')).status, 403);
  assert.equal((await (await call('capabilities')).json()).output_location, undefined);
  const caps = await (await fetch(endpoint + 'capabilities', { headers: { cookie } })).json();
  assert.deepEqual(caps.output_location, outputLocation);
  assert.equal(caps.history_selection, true);
  assert.equal(outputLocation.directory, join(temp, 'outputs'));
  const job = (await done(await (await submit(request)).json())).at(-1)!;
  const [pic] = job.outputs;
  const input = await (
    await call('assets', {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: readFileSync(pathOf(pic)),
    })
  ).json();
  assert.equal(input.kind, 'inputs');
  assert.equal((await reveal({ asset_id: input.id })).status, 404);
  assert.equal((await reveal({ asset_id: '../outputs' })).status, 400);
  assert.equal((await reveal({ path: pathOf(pic) })).status, 400);
  assert.equal((await reveal({ asset_id: id('asset') })).status, 404);
  assert.deepEqual(opened, []);
  assert.equal((await reveal({})).status, 200);
  assert.equal((await reveal({ asset_id: pic.id })).status, 200);
  assert.deepEqual(opened, [undefined, pathOf(pic)]);
  const file = join(temp, '공백 있는 경로', 'sample.png');
  assert.deepEqual(folderCommand(file, 'win32').args, ['/select,', file]);
  assert.deepEqual(folderCommand(file, 'darwin'), { exe: '/usr/bin/open', args: ['-R', file] });
  assert.deepEqual(folderCommand(undefined, 'darwin').args, [join(temp, 'outputs')]);
  assert.deepEqual(folderCommand(file, 'linux').args, [join(temp, 'outputs')]);
  rmSync(pathOf(pic));
  assert.equal((await reveal({ asset_id: pic.id })).status, 404);
  assert.deepEqual(opened, [undefined, pathOf(pic)]);
  const missing = await (await purge(job.id)).json();
  assert.equal(missing.deleted_files, 0);
  assert.deepEqual(missing.deleted_outputs, [pic.id]);
});

test('file deletion is explicit, scoped to visible outputs and durable across retries and restart', async () => {
  const params = { ...request, count: 3 };
  const job = (await done(await (await submit(params, 'file-purge')).json())).at(-1)!;
  const [a, b, c] = job.outputs;
  const picture = job.id + '/outputs/' + b.id;
  for (const query of ['delete_files=1', 'delete_files=', 'delete_files=true&delete_files=false', 'path=/'])
    assert.equal((await call('history/' + job.id + '?' + query, { method: 'DELETE' })).status, 400);
  assert.equal(
    (await fetch(endpoint + 'history/' + picture + '?delete_files=true', { method: 'DELETE' })).status,
    401,
  );
  assert.equal((await purge(job.id + '/outputs/' + id('asset'))).status, 404);
  const first = await call('history/' + job.id);
  assert.equal((await first.json()).files, 3);
  assert.deepEqual(
    await (
      await call('history/' + job.id + '/outputs/' + a.id + '?delete_files=false', { method: 'DELETE' })
    ).json(),
    { removed: 1 },
  );
  assert.equal((await purge(job.id, first.headers.get('etag')!)).status, 412);
  assert.equal((await purge(job.id + '/outputs/' + a.id)).status, 404);
  assert.equal(existsSync(pathOf(b)), true);
  const preview = await call('history/' + picture);
  const result = await (await purge(picture, preview.headers.get('etag')!)).json();
  assert.deepEqual(result, {
    removed: 1,
    deleted_files: 1,
    deleted_outputs: [b.id],
    protected_files: 0,
    failed_files: 0,
  });
  assert.equal(existsSync(pathOf(b)), false);
  assert.equal((await call('assets/' + b.id)).status, 404);
  assert.equal((await submit({ ...request, mode: 'edit', references: [b.id] })).status, 400);
  assert.deepEqual(db.historyEntry(job.id)?.outputs, [c]);
  assert.deepEqual((await (await submit(params, 'file-purge')).json()).outputs, [a, c]);
  assert.equal((await (await purge(job.id)).json()).deleted_files, 1);
  assert.equal((await purge(job.id)).status, 404);
  const reopened = new Store();
  try {
    assert.equal(reopened.historyEntry(job.id), undefined);
    assert.equal(reopened.getAsset(c.id), undefined);
    assert.equal(existsSync(pathOf(c)), false);
    assert.equal(existsSync(pathOf(a)), true);
    assert.deepEqual(reopened.get(job.id)?.outputs, [a]);
  } finally {
    reopened.db.close();
  }
});

test('selection across jobs keeps siblings and references, and rejects stale or invalid selections', async () => {
  const select = (outputs: string[], method = 'POST', tag?: string, files = false) =>
    call('history/selection' + (files ? '?delete_files=true' : ''), {
      method,
      headers: { 'Content-Type': 'application/json', ...(tag ? { 'If-Match': tag } : {}) },
      body: JSON.stringify({ outputs }),
    });
  const first = (await done(await (await submit({ ...request, count: 3 })).json())).at(-1)!;
  const [a, b, c] = first.outputs;
  const second = (await done(await (await submit({ ...request, count: 2 })).json())).at(-1)!;
  const [d, e] = second.outputs;
  for (const bad of [[], [a.id, a.id], ['../' + a.id], Array.from({ length: 401 }, () => id('asset'))])
    assert.equal((await select(bad)).status, 400);
  assert.equal((await select([id('asset'), b.id], 'DELETE')).status, 412);
  const ids = [a.id, b.id, d.id];
  const original = await select(ids);
  assert.equal((await original.json()).files, 3);
  const edit = (await done(await (await submit({ ...request, mode: 'edit', references: [a.id] })).json())).at(
    -1,
  )!;
  assert.equal((await select(ids, 'DELETE', original.headers.get('etag')!, true)).status, 412);
  assert.deepEqual(db.historyEntry(first.id)?.outputs, first.outputs);
  const plan = await select(ids);
  const { files, records, protected_files } = await plan.json();
  assert.deepEqual([files, records, protected_files], [2, 2, 1]);
  const result = await (await select(ids, 'DELETE', plan.headers.get('etag')!, true)).json();
  assert.deepEqual(result.deleted_outputs.sort(), [b.id, d.id].sort());
  assert.equal(result.protected_files, 1);
  assert.deepEqual(db.historyEntry(first.id)?.outputs, [a, c]);
  assert.deepEqual(db.historyEntry(second.id)?.outputs, [e]);
  assert.equal((await select(ids, 'DELETE')).status, 412);
  assert.deepEqual(await (await select([a.id, c.id, e.id], 'DELETE')).json(), { removed: 2 });
  assert.equal(db.historyEntry(first.id), undefined);
  assert.equal(db.historyEntry(second.id), undefined);
  assert.ok(db.historyEntry(edit.id));
  for (const p of [a, c, e]) assert.ok(existsSync(pathOf(p)));
  for (const p of [b, d]) assert.ok(!existsSync(pathOf(p)));
});

test('bulk deletion protects ongoing edits, masks, training sources, originals and unrelated files', async () => {
  const job = (await done(await (await submit({ ...request, count: 4 })).json())).at(-1)!;
  const [source, mask, trained, independent] = job.outputs;
  const original = await (
    await call('assets', {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: readFileSync(pathOf(source)),
    })
  ).json();
  const dataset = await call('training/datasets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: '보관',
      trigger: 'keep',
      items: [{ asset_id: trained.id, caption: 'keep flower' }],
    }),
  });
  assert.equal(dataset.status, 201);
  const extra = join(temp, 'outputs', 'unrelated.png');
  writeFileSync(extra, 'not generated by this app');
  for (let i = 0; i < 102; i++) db.add({ ...job, id: id('job'), state: 'failed', outputs: [] }, null, '');
  const preview = await call('history/finished');
  const edit = await (
    await submit({ ...request, mode: 'edit', references: [source.id], mask: mask.id })
  ).json();
  assert.equal((await purge(edit.id)).status, 409);
  assert.equal((await purge('finished', preview.headers.get('etag')!)).status, 412);
  const result = await (await purge('finished')).json();
  assert.ok(result.removed > 100);
  assert.equal(result.protected_files, 3);
  assert.ok(result.deleted_outputs.includes(independent.id));
  assert.deepEqual(db.historyEntry(job.id)?.outputs, [source, mask, trained]);
  assert.equal((await done(edit)).at(-1)?.state, 'succeeded');
  assert.equal((await (await purge(job.id)).json()).protected_files, 3);
  const cleared = await (await purge('finished')).json();
  assert.equal(cleared.deleted_files, 3);
  assert.equal(cleared.protected_files, 1);
  assert.deepEqual(db.historyEntry(job.id)?.outputs, [trained]);
  assert.equal(existsSync(pathOf(source)), false);
  assert.equal(existsSync(pathOf(mask)), false);
  assert.equal(existsSync(pathOf(trained)), true);
  assert.equal(existsSync(pathOf(original)), true);
  assert.equal(readFileSync(extra, 'utf8'), 'not generated by this app');
});

test('unsafe output locations stay in history for retry', async () => {
  const job = (await done(await (await submit(request)).json())).at(-1)!;
  const [pic] = job.outputs;
  const file = pathOf(pic);
  rmSync(file);
  mkdirSync(file);
  const result = await (await purge(job.id)).json();
  assert.equal(result.failed_files, 1);
  assert.equal(result.removed, 0);
  assert.ok(db.getAsset(pic.id) && db.historyEntry(job.id));
  assert.ok(existsSync(file));
});

// This test shuts the server queue down. Keep it after all submission tests.
test('cancel active process, start next job and recover interrupted job records', async () => {
  const a = await (await submit(request)).json(),
    b = await (await submit(request)).json();
  assert.equal((await (await cancel(a.id)).json()).state, 'cancelling');
  const j = (await done(b)).at(-1)!;
  assert.equal(db.get(a.id)?.state, 'cancelled');
  assert.equal(j.state, 'succeeded');
  assert.ok(db.get(a.id)!.ended! <= j.started!);
  const c = await (await submit(request)).json();
  await queue.shutdown();
  assert.equal(db.get(c.id)?.state, 'interrupted');
  db.update({ ...c, state: 'running' });
  const recovered = new Queue(db, fixture);
  recovered.start();
  assert.equal(db.get(c.id)?.state, 'interrupted');
  assert.equal(db.get(b.id)?.state, 'succeeded');
  await recovered.shutdown();
});
