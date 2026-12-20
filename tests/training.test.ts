import { after, before, test } from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import { pythonPath, workerEnv } from '../scripts/platform.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import type { Run } from '../server/training.js';

const tmp = mkdtempSync(join(tmpdir(), 'atelier-훈련-'));
process.env.ATELIER_DEV = '1';
process.env.ATELIER_DEV_DATA = tmp;
const { Store, root, data, hash } = await import('../server/store.js');
const { Queue } = await import('../server/queue.js');
const { application } = await import('../server/http.js');
const { adapterPath, runPath } = await import('../server/training.js');
const db = new Store(),
  queue = new Queue(db),
  server = application(db, queue);
const auth = { Authorization: 'Bearer ' + db.issue('test').token };
let base = '',
  ds = '',
  image = '',
  second = '',
  saved: Run;
const runs = 'training/runs',
  datasets = 'training/datasets';
function cli(args: string[], input?: unknown) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [join(root, 'scripts/client.mjs'), ...args],
      {
        cwd: tmp,
        windowsHide: true,
        timeout: 15000,
        env: {
          ...process.env,
          ATELIER_TOKEN: auth.Authorization.slice(7),
          ATELIER_PORT: new URL(base).port,
          ATELIER_REQUEST_KEY: '',
        },
      },
      (error, stdout, stderr) => (error ? reject(Error(stderr)) : resolve(stdout.trim())),
    );
    child.stdin!.end(JSON.stringify(input));
  });
}
const request = (path: string, body?: any, key?: string) =>
  fetch(base + path, {
    headers: { ...auth, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
    method: body === undefined ? 'GET' : 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
async function api(path: string, body?: any, key?: string) {
  const res = await request(path, body, key);
  const value = await res.json();
  assert.ok(res.ok, path + ' ' + JSON.stringify(value));
  return value;
}
async function upload(name: string) {
  const res = await fetch(base + 'assets', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'image/png' },
    body: readFileSync(join(root, 'dashboard/examples', name + '.png')),
  });
  assert.equal(res.status, 201);
  return (await res.json()).id;
}
async function events(path: string) {
  const res = await request(path + '/events');
  assert.equal(res.status, 200);
  return (await res.text())
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)));
}
const dataset = () => ({
  name: '풍경',
  trigger: 'leaf',
  items: [
    { asset_id: image, caption: 'leaf, 연못', split: 'train' },
    { asset_id: second, caption: '기차', split: 'holdout' },
  ],
});
before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/';
  queue.start();
  image = await upload('pond');
  second = await upload('train');
});
after(async () => {
  server.close();
  server.closeAllConnections();
  await queue.shutdown();
  db.db.close();
  rmSync(tmp, { force: true, recursive: true });
});
test('worker rejects invalid numbers, insufficient space and incomplete ZIPs before publishing', () => {
  execFileSync(
    pythonPath(root),
    [
      '-c',
      `
from unittest.mock import patch
from unittest import TestCase
from pathlib import Path
from zipfile import ZipFile
from tempfile import TemporaryDirectory
from train import check_space, check_update, verify_checkpoint
case = TestCase()
with patch("train.shutil.disk_usage") as usage:
    usage.return_value.free = 1024
    with case.assertRaisesRegex(OSError, "disk_full"):
        check_space()
for loss, grad in [(float('inf'), 0.), (0., float('nan'))]:
    with case.assertRaisesRegex(ValueError, "nonfinite"):
        check_update(loss, grad)
with TemporaryDirectory() as folder:
    archive = Path(folder) / 'partial.zip'
    dest = Path(folder) / 'temp.safetensors'
    with ZipFile(archive, 'w') as out:
        out.writestr("run.json", "{}")
    with case.assertRaisesRegex(ValueError, "invalid_checkpoint"):
        verify_checkpoint(archive, 1, {}, dest)
    case.assertFalse(dest.exists())
`,
    ],
    { cwd: join(root, 'worker'), env: workerEnv(), windowsHide: true },
  );
});

test('authenticated snapshots, disjoint evaluation files and nested idempotency', async () => {
  assert.equal((await fetch(base + runs)).status, 401);
  assert.equal((await fetch(base + 'training')).status, 401);
  assert.deepEqual((await api('training')).counts, { datasets: 0, runs: 0, loras: 0 });
  assert.equal((await api('capabilities')).training.simulated, true);
  const invalid = dataset();
  invalid.items[0].caption = ' ';
  assert.equal((await request(datasets, invalid)).status, 400);
  invalid.items[0].caption = 'leaf';
  invalid.items[0].asset_id = await upload('train');
  assert.equal((await request(datasets, invalid)).status, 400);
  assert.equal((await request(datasets, { ...dataset(), path: '../' })).status, 400);
  const [a, b] = await Promise.all([api(datasets, dataset(), 'ds'), api(datasets, dataset(), 'ds')]);
  assert.equal(a.id, b.id);
  ds = a.id;
  const change = dataset();
  change.items[0].caption = 'leaf, changed';
  assert.equal((await request(datasets, change, 'ds')).status, 409);
  assert.equal((await api(datasets + '/' + ds)).count, 1);
  assert.deepEqual(Object.keys(a.files).sort(), [
    'holdout/0002.png',
    'holdout/0002.txt',
    'train/0001.png',
    'train/0001.txt',
  ]);
  assert.equal((await request(runs, { dataset_id: ds, epochs: -3 })).status, 400);
  assert.equal((await request(runs, { dataset_id: ds, preset: 'turbo' })).status, 400);
});
test('image, training, image share the GPU slot and produce registerable checkpoints', async () => {
  const a = await api('jobs', { prompt: 'a' });
  const r = await api(runs, { dataset_id: ds, epochs: 3 }, 'one');
  assert.equal((await api(runs, { epochs: 3, dataset_id: ds }, 'one')).id, r.id);
  const b = await api('jobs', { prompt: 'b' });
  // Equal wall times must not move the second image in front of the training run.
  const pendingImage = db.get(b.id)!;
  pendingImage.created = r.created;
  db.update(pendingImage);
  const log = await events(runs + '/' + r.id);
  saved = log.at(-1);
  assert.equal(saved.state, 'succeeded', JSON.stringify(saved));
  assert.equal(saved.simulated, true);
  assert.deepEqual(
    saved.checkpoints.map((cp) => cp.step),
    [1, 2, 3],
  );
  const end = (await events('jobs/' + b.id)).at(-1);
  assert.ok((await api('jobs/' + a.id)).ended <= saved.started! && saved.ended! <= end.started);
  assert.equal(end.state, 'succeeded');
  assert.equal((await request(runs + '/' + r.id + '/resume', {})).status, 409);
});
test('training status, filters, pagination and checkpoint decisions match the same run', async () => {
  const spec = await (await fetch(new URL('/openapi.json', base))).json();
  assert.deepEqual(spec.security, [{ bearer: [] }]);
  for (const path of [
    '/training/runs/{id}',
    '/loras/{id}',
    '/history/{id}',
    '/history/{id}/outputs/{output}',
    '/history/finished',
  ])
    assert.ok(spec.paths[path].delete.responses[200], path);
  for (const path of ['/loras/{id}/register', '/loras/{id}/unregister'])
    assert.ok(spec.paths[path].post.responses[200], path);
  for (const path of ['/training', '/training/runs/{id}/checkpoints', '/loras/{id}', '/loras/{id}/file'])
    assert.ok(spec.paths[path].get.responses[200], path);
  const guide = await fetch(new URL('/api-guide.md', base));
  assert.match(await guide.text(), /training download/);
  const status = await api('training');
  assert.deepEqual(status.capabilities, (await api('capabilities')).training);
  assert.deepEqual(status.counts, { datasets: 1, runs: 1, loras: 0 });
  assert.equal(status.running, null);
  assert.deepEqual(status.queued, []);
  assert.deepEqual(await api(runs + '?dataset_id=' + ds + '&state=succeeded&limit=1'), [saved]);
  assert.deepEqual(await api(runs + '?state=running'), []);
  assert.deepEqual(await api(datasets + '?offset=1'), []);
  for (const path of [
    runs + '?limit=101',
    runs + '?state=all',
    runs + '?dataset_id=x',
    datasets + '?offset=-1',
    'loras?run_id=x',
    'loras?limit=0',
  ])
    assert.equal((await request(path)).status, 400);
  const path = runs + '/' + saved.id + '/checkpoints';
  assert.equal((await fetch(base + path)).status, 401);
  const files = await api(path);
  assert.equal(files.can_discard, true);
  assert.equal(
    files.bytes,
    saved.checkpoints.reduce((n, cp) => n + cp.bytes, 0),
  );
  assert.ok(files.checkpoints.every((cp: any) => cp.present && cp.can_register && !cp.can_resume));
  const invalid = await fetch(base + path + '?step=1', { method: 'DELETE', headers: auth });
  assert.equal(invalid.status, 400);
  assert.equal((await api(path)).checkpoints.length, 3);
});
test('registration protects its source, downloads verify content and use the existing token policy', async () => {
  const request = { run_id: saved.id, step: 3, name: '다운로드' };
  const saving = queue.training.promote(request, null, '');
  assert.equal(queue.training.checkpoints(saved).can_discard, false);
  assert.throws(() => queue.training.discardCheckpoints(saved), /등록/);
  assert.throws(() => queue.training.deleteRun(saved), /등록/);
  const a = await saving;
  const path = 'loras/' + a.id;
  assert.equal((await fetch(base + path)).status, 401);
  assert.equal((await fetch(base + path + '/file')).status, 401);
  const token = db.issue('temporary');
  db.revoke(token.id);
  assert.equal(
    (
      await fetch(base + path + '/file', {
        headers: { Authorization: 'Bearer ' + token.token },
      })
    ).status,
    401,
  );
  assert.deepEqual(await api('loras?run_id=' + saved.id), [await api(path)]);
  const file = await fetch(base + path + '/file', { headers: auth });
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('etag'), '"' + a.sha256 + '"');
  assert.equal(file.headers.get('content-type'), 'application/json');
  assert.match(file.headers.get('content-disposition')!, /\.preview\.json"$/);
  assert.equal(hash(Buffer.from(await file.arrayBuffer())), a.sha256);
  writeFileSync(adapterPath(a.id), Buffer.alloc(a.bytes));
  const broken = await fetch(base + path + '/file', { headers: auth });
  assert.equal(broken.status, 409);
  assert.equal((await broken.json()).error, 'lora_unavailable');
  assert.equal((await api(path)).available, false);
  assert.equal((await fetch(base + 'loras/lora_' + '0'.repeat(32) + '/file', { headers: auth })).status, 404);
});
test('Omni and personal strengths are independent in generation, prompt review and masked edits', async () => {
  const a = await api('loras', { run_id: saved.id, step: 1, name: '연못 조합' });
  const gen = { profile: 'omni', prompt: 'test', lora_id: a.id };
  const omni = (await api('capabilities')).profiles.find((p: any) => p.profile === 'omni').adapter;
  for (const extra of [
    { profile: 'base', omni_scale: 0.3 },
    { profile: 'turbo', lora_id: undefined, omni_scale: 0.3 },
    { omni_scale: 0 },
    { omni_scale: 1.01 },
    { omni_scale: '0.5' },
    { omni_scale: null },
    { lora_scale: -0.1 },
    { lora_scale: 1.01 },
    { lora_scale: 0.7, lora_id: undefined },
    { omni_path: 'file.safetensors' },
  ])
    assert.equal((await request('jobs', { ...gen, ...extra })).status, 400);
  const job = await api('jobs', gen);
  assert.equal(job.request.omni_scale, 1);
  assert.equal(job.request.lora_scale, 0.8);
  assert.deepEqual(job.model.omni_adapter, omni);
  assert.equal(job.model.adapter.sha256, a.sha256);
  const generated = (await events('jobs/' + job.id)).at(-1);
  assert.equal(generated.state, 'succeeded');
  assert.equal(generated.applied_prompt, 'leaf, test');
  const combo = { ...gen, references: [image], lora_scale: 0.37, omni_scale: 0.65 };
  const rewrite = await api('jobs', { ...combo, mode: 'enhance', enhancer: 'heretic' });
  const reviewed = (await events('jobs/' + rewrite.id)).at(-1);
  assert.equal(reviewed.applied_prompt, 'leaf, heretic test');
  const edit = await api('jobs', {
    ...combo,
    mode: 'edit',
    source_job_id: rewrite.id,
    prompt: reviewed.applied_prompt,
    strength: 0.45,
    mask: image,
  });
  const edited = (await events('jobs/' + edit.id)).at(-1);
  assert.equal(edited.state, 'succeeded');
  assert.equal(edited.request.strength, 0.45);
  assert.equal(edited.model.adapter.scale, 0.37);
  assert.deepEqual(edited.model.omni_adapter, { ...omni, scale: 0.65 });
  assert.equal(edited.metrics.lora_scale, 0.37);
  assert.equal(edited.metrics.omni_scale, 0.65);
  assert.equal(edited.applied_prompt, reviewed.applied_prompt);
  const solo = await api('jobs', { profile: 'omni', prompt: 'test', omni_scale: 0.25 });
  assert.deepEqual(solo.model.adapter, { ...omni, scale: 0.25 });
  assert.equal(solo.model.omni_adapter, undefined);
  const queued = await api('jobs', { ...gen, lora_scale: 1, omni_scale: 0.01 });
  const stale = db.get(queued.id)!;
  assert.equal(stale.state, 'queued');
  stale.model.omni_adapter!.scale = 0.42;
  db.update(stale);
  const failed = (await events('jobs/' + queued.id)).at(-1);
  assert.equal(failed.state, 'failed');
  assert.match(failed.error, /Omni/);
  assert.equal(db.get(solo.id)!.state, 'succeeded');
});
test('Omni Turbo keeps a trained LoRA and rejects a changed accelerator on the queue', async () => {
  const a = await api('loras', { run_id: saved.id, step: 1, name: '가속 시험' });
  const gen = { profile: 'omni-turbo-8', prompt: 'pond', lora_id: a.id, lora_scale: 0.57, omni_scale: 0.85 };
  const one = await api('jobs', gen);
  const next = await api('jobs', { ...gen, profile: 'omni-turbo-4' });
  assert.equal(one.model.adapter.id, a.id);
  assert.equal(one.model.omni_adapter.scale, 0.85);
  assert.equal(one.model.turbo_adapter.scale, 1);
  const stale = db.get(next.id)!;
  stale.model.turbo_adapter = one.model.turbo_adapter;
  db.update(stale);
  const result = (await events('jobs/' + one.id)).at(-1);
  assert.equal(result.state, 'succeeded');
  assert.equal(result.applied_prompt, 'leaf, pond');
  assert.equal(result.metrics.lora_scale, 0.57);
  assert.equal(result.metrics.personal_layers, 224);
  assert.equal((await events('jobs/' + next.id)).at(-1).state, 'failed');
});
test('Turbo and base LoRA trigger survives rewriting, editing and reuse, and corrupted files are rejected', async () => {
  const val = { run_id: saved.id, step: 2, name: '연못 2' };
  const a = await api('loras', val);
  assert.equal(a.simulated, true);
  assert.equal((await api('loras'))[0].available, true);
  const gen = { profile: 'base', prompt: 'test', lora_id: a.id };
  for (const extra of [
    { profile: 'turbo', lora_scale: 0 },
    { mode: 'enhance', enhancer: 'heretic' },
    { profile: 'turbo', omni_scale: 0.5 },
    { lora_scale: 0 },
    { lora_scale: 4 },
    { lora_id: '../foo' },
    { lora_path: '/tmp/bar' },
  ])
    assert.equal((await request('jobs', { ...gen, ...extra })).status, 400);
  for (const options of [
    { profile: 'turbo' },
    { mode: 'edit', references: [image], prompt_mode: 'enhance', lora_scale: 0.45 },
  ]) {
    const turbo = await api('jobs', { prompt: 'test', lora_id: a.id, ...options });
    assert.equal(turbo.request.profile, 'turbo');
    assert.equal(turbo.model.steps, 8);
    assert.equal(turbo.model.cfg, 1);
    assert.equal(turbo.model.adapter.sha256, a.sha256);
    assert.equal(turbo.model.adapter.scale, options.lora_scale ?? 0.8);
    const result = (await events('jobs/' + turbo.id)).at(-1);
    assert.equal(result.state, 'succeeded');
    assert.equal(result.applied_prompt, options.mode ? 'leaf, builtin test' : 'leaf, test');
  }
  const job = await api('jobs', gen);
  assert.equal(job.request.lora_scale, 0.8);
  assert.equal(job.model.adapter.sha256, a.sha256);
  const direct = (await events('jobs/' + job.id)).at(-1);
  assert.equal(direct.state, 'succeeded');
  assert.equal(direct.applied_prompt, 'leaf, test');
  assert.equal(direct.request.prompt, 'test');
  const rewrite = await api('jobs', { ...gen, mode: 'enhance', prompt: 'leaf, 봄 연못' });
  const rewritten = (await events('jobs/' + rewrite.id)).at(-1);
  assert.equal(rewritten.enhancement.prompt, 'leaf, builtin 봄 연못');
  assert.equal(rewritten.applied_prompt, rewritten.enhancement.prompt);
  assert.deepEqual(rewritten.outputs, []);
  const applied = { ...gen, prompt: rewritten.applied_prompt, source_job_id: rewrite.id };
  assert.equal((await request('jobs', { ...applied, lora_id: undefined })).status, 400);
  const generated = await api('jobs', applied);
  assert.equal((await events('jobs/' + generated.id)).at(-1).applied_prompt, applied.prompt);
  const edit = await api('jobs', {
    ...gen,
    prompt: 'leaflet',
    mode: 'edit',
    prompt_mode: 'enhance',
    references: [image],
    transparent: true,
  });
  const edited = (await events('jobs/' + edit.id)).at(-1);
  assert.equal(edited.enhancement.prompt, 'leaf, builtin leaflet');
  assert.equal(edited.applied_prompt, 'transparent leaf, builtin leaflet');
  writeFileSync(adapterPath(a.id), Buffer.alloc(a.bytes));
  const broken = await api('jobs', gen);
  assert.equal((await events('jobs/' + broken.id)).at(-1).state, 'failed');
  assert.equal((await api('loras'))[0].available, false);
  assert.equal((await request('jobs', gen)).status, 409);
  const next = await api('jobs', { profile: 'base', prompt: 'plain' });
  assert.equal((await events('jobs/' + next.id)).at(-1).state, 'succeeded');
  writeFileSync(join(runPath(saved.id), 'checkpoints', '0000002_checkpoint.zip'), 'bad');
  assert.equal((await request('loras', val)).status, 422);
});
test('cancel, resume in a distinct directory and reject changed input', async () => {
  const run = await api(runs, { dataset_id: ds, epochs: 9 });
  const queued = await api(runs, { dataset_id: ds });
  // Training waits for the previous image worker to release the GPU slot.
  if (queue.training.run(run.id).state === 'queued')
    await once(queue, run.id, { signal: AbortSignal.timeout(5000) });
  const status = await api('training');
  assert.equal(status.running, run.id);
  assert.deepEqual(status.queued, [queued.id]);
  assert.equal((await request(runs + '/' + queued.id + '/cancel', { id: run.id })).status, 400);
  assert.equal((await api(runs + '/' + queued.id + '/cancel', {})).state, 'cancelled');
  for (let i = 0; i < 150 && !queue.training.run(run.id).checkpoints.length; i++) await sleep(20);
  await api(runs + '/' + run.id + '/cancel', {});
  const stopped = (await events(runs + '/' + run.id)).at(-1);
  assert.equal(stopped.state, 'cancelled');
  assert.ok(stopped.checkpoints.length);
  const path = runs + '/' + run.id + '/checkpoints';
  const files = await api(path);
  assert.ok(files.checkpoints.at(-1).can_resume);
  assert.equal(files.checkpoints.filter((cp: any) => cp.can_resume).length, 1);
  assert.equal((await request(runs + '/' + run.id + '/resume', { seed: 5 })).status, 400);
  const next = await api(runs + '/' + run.id + '/resume', {});
  assert.equal((await fetch(base + runs + '/' + run.id, { method: 'DELETE', headers: auth })).status, 409);
  const inUse = await api(path);
  assert.equal(inUse.can_discard, false);
  assert.equal(inUse.checkpoints.at(-1).can_resume, false);
  assert.equal(next.start, stopped.checkpoints.at(-1).step);
  assert.notEqual(next.id, run.id);
  assert.equal((await events(runs + '/' + next.id)).at(-1).state, 'succeeded');
  writeFileSync(join(data, 'lora', 'datasets', ds, 'train', '0001.txt'), 'changed');
  const bad = await api(runs + '/' + run.id + '/resume', {});
  const last = (await events(runs + '/' + bad.id)).at(-1);
  assert.equal(last.state, 'failed');
  assert.match(last.error, /자료/);
});

test('discard only inactive checkpoints and preserve registered files, inputs and history', async () => {
  const del = (id: string) =>
    fetch(base + runs + '/' + id + '/checkpoints', { method: 'DELETE', headers: auth });
  const valid = await api(datasets, dataset());
  const active = await api(runs, { dataset_id: valid.id, epochs: 1000 });
  assert.equal((await del(active.id)).status, 409);
  await api(runs + '/' + active.id + '/cancel', {});
  await events(runs + '/' + active.id);
  const registered = await api('loras', { name: '보관', run_id: saved.id, step: 1 });
  assert.equal((await del(saved.id)).status, 200);
  const history = await api(runs + '/' + saved.id);
  assert.equal(history.checkpoints.length, 0);
  assert.equal((await api(runs + '/' + saved.id + '/checkpoints')).can_discard, false);
  assert.equal(history.state, 'succeeded');
  assert.equal((await api(datasets + '/' + ds)).items.length, 2);
  const use = await api('jobs', { profile: 'base', prompt: 'proof', lora_id: registered.id });
  assert.equal((await events('jobs/' + use.id)).at(-1).state, 'succeeded');
  assert.equal((await request('loras', { name: '정리 후', run_id: saved.id, step: 1 })).status, 409);
});
test('history deletion, reversible unregister and permanent file deletion stay independent', async () => {
  const del = (path: string) => fetch(base + path, { headers: auth, method: 'DELETE' });
  const d = await api(datasets, dataset());
  const params = { dataset_id: d.id, epochs: 3 };
  const run = await api(runs, params, 'cleanup-run');
  const path = runs + '/' + run.id;
  assert.equal((await del(path)).status, 409);
  assert.equal((await events(path)).at(-1).state, 'succeeded');
  const register = { run_id: run.id, step: 1, name: '독립 파일' };
  const a = await api('loras', register, 'cleanup-lora');
  const url = 'loras/' + a.id;
  // Old versions didn't store a "registered" flag.
  db.db.prepare("UPDATE training SET json=json_remove(json,'$.registered') WHERE id=?").run(a.id);
  assert.equal((await api(url)).registered, true);
  assert.equal((await api('loras?run_id=' + run.id))[0].id, a.id);
  const job = { lora_id: a.id, profile: 'base', prompt: '사용 중' };
  const first = await api('jobs', job);
  const queued = await api('jobs', job);
  assert.equal((await del(url)).status, 409);
  assert.equal((await request(url + '/unregister', {})).status, 409);
  assert.equal((await events('jobs/' + queued.id)).at(-1).state, 'succeeded');
  assert.equal((await api('jobs/' + first.id)).state, 'succeeded');
  assert.equal((await fetch(base + path, { method: 'DELETE' })).status, 401);
  assert.equal((await del(path + '?step=1')).status, 400);
  assert.equal((await del(path)).status, 200);
  assert.equal((await request(path)).status, 404);
  assert.equal((await request(runs, params, 'cleanup-run')).status, 410);
  assert.equal(existsSync(join(runPath(run.id), 'checkpoints', '0000001_checkpoint.zip')), false);
  assert.equal((await api(datasets + '/' + d.id)).count, 1);
  assert.equal((await api(url)).available, true);
  assert.equal((await request(url + '/unregister', { id: a.id })).status, 400);
  const count = (await api('training')).counts.loras;
  const off = await api(url + '/unregister', {});
  assert.equal(off.registered, false);
  assert.equal(off.available, false);
  assert.equal((await api('training')).counts.loras, count - 1);
  assert.deepEqual(await api('loras?run_id=' + run.id), []);
  assert.deepEqual(await api('loras?registered=false&run_id=' + run.id), [off]);
  assert.equal((await request('loras?registered=no')).status, 400);
  assert.equal((await request('jobs', job)).status, 409);
  assert.equal((await request(url + '/file')).status, 409);
  assert.equal(hash(readFileSync(adapterPath(a.id))), a.sha256);
  assert.equal((await api(url + '/register', {})).available, true);
  const retry = await api('jobs', job);
  assert.equal((await events('jobs/' + retry.id)).at(-1).state, 'succeeded');
  const other = join(data, 'lora', 'adapters', a.id, 'keep.txt');
  writeFileSync(other, 'not managed by the application');
  assert.equal((await del(url + '/file')).status, 404);
  assert.equal((await del(url)).status, 200);
  assert.equal((await request(url)).status, 404);
  assert.equal((await request('loras', register, 'cleanup-lora')).status, 410);
  assert.equal(existsSync(adapterPath(a.id)), false);
  assert.equal(existsSync(other), true);
  assert.equal((await api('jobs/' + retry.id)).model.adapter.sha256, a.sha256);
});

test('transparency, Korean labels, invalid values and content limits', async () => {
  const alpha = await upload('alpha');
  const record = {
    name: '투명',
    trigger: '잎',
    background: '#aa22bb',
    items: [{ asset_id: alpha, caption: '잎, 투명한 그림' }],
  };
  const d = await api(datasets, record);
  const folder = join(data, 'lora', 'datasets', d.id, 'train');
  assert.equal(readFileSync(join(folder, '0001.txt'), 'utf8'), record.items[0].caption);
  assert.equal(d.background, '#aa22bb');
  assert.equal((await request(datasets, { ...record, background: 'transparent' })).status, 400);
  assert.equal(
    (await request(datasets, { ...record, items: [{ asset_id: alpha, caption: '잎'.repeat(257) }] })).status,
    400,
  );
  assert.equal(
    (await request(datasets, { ...record, items: [{ asset_id: alpha, caption: '잎', split: 'holdout' }] }))
      .status,
    400,
  );
  assert.equal((await request(runs, { dataset_id: d.id, epochs: 1001 })).status, 400);
  assert.equal((await request(runs, { dataset_id: d.id, seed: -1 })).status, 400);
  const r = await api(runs, { dataset_id: d.id, epochs: 1 });
  assert.equal((await events(runs + '/' + r.id)).at(-1).state, 'succeeded');
});
test('agent CLI manages training, registration and downloads on an isolated HTTP server', async () => {
  const train = async (cmd: string, id?: string, input?: unknown) =>
    JSON.parse(await cli(['training', cmd, ...(id ? [id] : [])], input));
  assert.equal((await train('status')).capabilities.simulated, true);
  const asset_id = await cli(['upload', join(root, 'dashboard/examples/pond.png')]);
  const input = { name: '도구', trigger: 'leaf', items: [{ asset_id, caption: 'leaf, 연못' }] };
  const created = await train('create-dataset', undefined, input);
  assert.deepEqual(await train('datasets', created.id), created);
  const r = await train('start', undefined, { dataset_id: created.id });
  const done = await train('wait', r.id);
  assert.equal(done.state, 'succeeded');
  assert.deepEqual(await train('runs', r.id), done);
  const cp = (await train('checkpoints', r.id)).checkpoints[0];
  const a = await train('register', undefined, { run_id: r.id, step: cp.step, name: '도구 결과' });
  assert.equal((await train('loras', a.id)).available, true);
  const clean = await train('discard-checkpoints', r.id);
  assert.deepEqual(clean.checkpoints, []);
  const out = await train('download', a.id);
  assert.equal(out.simulated, true);
  assert.equal(hash(readFileSync(join(tmp, out.file))), cp.adapter_sha256);
  assert.equal((await train('unregister', a.id)).registered, false);
  assert.equal((await train('unregistered'))[0].id, a.id);
  assert.equal((await train('reregister', a.id)).registered, true);
  assert.equal((await train('delete-lora', a.id)).deleted, true);
  assert.equal((await train('delete-run', r.id)).deleted, true);
  await assert.rejects(cli(['training', 'discard-checkpoints', '../invalid']), /ID/);
  await assert.rejects(cli(['training', 'download', r.id]), /ID/);
});
function externalFile(target = 'attn.to_q', pair = true, dtype = 'F32') {
  const prefix = 'transformer.transformer_blocks.0.' + target;
  const size = 4096 * (dtype === 'F32' ? 4 : 2);
  const entries = {
    [prefix + '.lora_A.weight']: { dtype, shape: [1, 4096], data_offsets: [0, size] },
    ...(pair ? { [prefix + '.lora_B.weight']: { dtype, shape: [4096, 1], data_offsets: [size, 2 * size] } } : {}),
  };
  const content = JSON.stringify(entries);
  const header = Buffer.from(content.padEnd(Math.ceil(content.length / 8) * 8));
  const n = Buffer.alloc(8);
  n.writeBigUInt64LE(BigInt(header.length));
  return Buffer.concat([n, header, Buffer.alloc(size * (pair ? 2 : 1), 0x31)]);
}

test('import validates raw LoRA data, handles sparse layers and preserves the original download', async () => {
  const path = 'loras/import?name=ink';
  const send = (body: Buffer, url = path, key = 'import-test') => fetch(base + url, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/octet-stream', 'Idempotency-Key': key },
    body: new Uint8Array(body),
  });
  const good = externalFile();
  const nonfinite = Buffer.from(good);
  nonfinite.writeFloatLE(NaN, good.length - 4);
  const count = (await api('training')).counts.loras;
  for (const bad of [Buffer.from('garbage'), externalFile('invalid'), externalFile('attn.to_k', false),
    externalFile('img_mlp.out'), nonfinite, good.subarray(0, -1), Buffer.concat([good, Buffer.alloc(1)])]) {
    const result = await send(bad);
    assert.equal(result.status, 422);
    assert.equal((await result.json()).error, 'invalid_lora');
  }
  assert.equal((await send(good, path + '&path=../file')).status, 400);
  assert.equal((await request(path, {})).status, 415);
  assert.equal((await api('training')).counts.loras, count);
  const res = await send(good);
  assert.equal(res.status, 201);
  const a = await res.json();
  assert.equal(a.source, 'external');
  assert.equal(a.layers, 1);
  assert.equal(a.trigger, '');
  assert.equal(a.sha256, hash(good));
  assert.equal(a.run_id, undefined);
  assert.equal((await (await send(good)).json()).id, a.id);
  assert.equal((await send(externalFile('attn.to_v'))).status, 409);
  const download = await request('loras/' + a.id + '/file');
  assert.match(download.headers.get('Content-Disposition')!, /safetensors/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), good);
  const file = join(tmp, 'ink.safetensors');
  writeFileSync(file, externalFile('attn.to_k', true, 'BF16'));
  const cliItem = JSON.parse(await cli(['training', 'import', file, '펜', 'sampleword']));
  assert.equal(cliItem.trigger, 'sampleword');
  for (const [profile, item] of [['omni-turbo-4', a], ['omni-turbo-8', cliItem], ['base', a], ['turbo', a], ['omni', a]]) {
    const job = await api('jobs', { mode: 'edit', prompt: 'cloud', profile, lora_id: item.id, references: [image] });
    const edited = (await events('jobs/' + job.id)).at(-1);
    assert.equal(edited.state, 'succeeded');
    assert.equal(edited.metrics.personal_layers, 1);
    assert.equal(edited.applied_prompt, item.trigger ? 'sampleword, cloud' : 'cloud');
    assert.equal(edited.model.adapter.source, 'external');
  }
  for (const item of [a, cliItem]) {
    const url = 'loras/' + item.id;
    assert.equal((await api(url + '/unregister', {})).available, false);
    assert.equal((await api(url + '/register', {})).available, true);
    assert.equal((await fetch(base + url, { method: 'DELETE', headers: auth })).status, 200);
    assert.ok(!existsSync(adapterPath(item.id, 'external')));
  }
  assert.ok(existsSync(file));
  assert.equal((await send(good)).status, 410);
});
test('recover interrupted training after restart and resume from the last verified save', async () => {
  const fresh = await api(datasets, dataset());
  const old = await api(runs, { dataset_id: fresh.id, epochs: 12 });
  for (let i = 0; i < 200 && !queue.training.run(old.id).checkpoints.length; i++) await sleep(20);
  await queue.shutdown();
  const partial = queue.training.run(old.id);
  assert.equal(partial.state, 'interrupted');
  assert.ok(partial.checkpoints.length > 0);
  // Simulate an unclean exit while writing a later ZIP.
  partial.state = 'running';
  queue.training.update(partial);
  const recovered = new Queue(db);
  recovered.start();
  try {
    const parent = recovered.training.run(old.id);
    assert.equal(parent.state, 'interrupted');
    const resumed = recovered.training.enqueue({}, null, '', parent);
    assert.equal(resumed.start, parent.checkpoints.at(-1)?.step);
    recovered.pump();
    for (let i = 0; i < 250 && recovered.training.pending().length; i++) await sleep(20);
    assert.equal(recovered.training.run(resumed.id).state, 'succeeded');
  } finally {
    await recovered.shutdown();
  }
});
