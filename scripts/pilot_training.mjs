// Optional end-to-end GPU test. Only synthetic images, a new database, an ephemeral loopback port.
import { strict as assert } from 'node:assert';
import { appendFileSync, readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { pythonPath, workerEnv } from './platform.ts';

const root = resolve(import.meta.dirname, '..');
mkdirSync(join(root, 'output'), { recursive: true });
const folder = mkdtempSync(join(root, 'output/training-pilot-'));
console.log(folder);
const full = process.argv.includes('--full');
const fixture = join(folder, 'fixture');
process.env.ATELIER_DATA = join(folder, 'local');
process.env.ATELIER_DEV = '0';
const { Store, development } = await import('../dist/server/store.js');
const { Queue } = await import('../dist/server/queue.js');
const { application } = await import('../dist/server/http.js');
assert.equal(development, false);
const db = new Store();
const q = new Queue(db);
const s = application(db, q);
const key = db.issue('temporary local test');
const events = join(folder, 'events.jsonl');
const log = (event) => appendFileSync(events, JSON.stringify({ at: Date.now(), ...event }) + '\n');
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
s.listen(0, '127.0.0.1');
await once(s, 'listening');
q.start();
const api = async (path, body) => {
  const response = await fetch('http://127.0.0.1:' + s.address().port + '/v1/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: 'Bearer ' + key.token,
      'Content-Type': Buffer.isBuffer(body) ? 'image/png' : 'application/json',
    },
    body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  const value = await response.json();
  assert.ok(response.ok, JSON.stringify(value));
  return value;
};
const upload = async (file) => (await api('assets', readFileSync(file))).id;
const report = { runs: [], adapters: [], jobs: [] };
const save = () => writeFileSync(join(folder, 'results.json'), JSON.stringify(report, null, 2));
async function execute(path, body, tag) {
  const queued = await api(path, body);
  console.log(tag, queued.id);
  const note = (item) => log({ tag, state: item.state, progress: item.progress });
  q.on(queued.id, note);
  try {
    let job;
    do {
      await sleep(600);
      job = await api(path + '/' + queued.id);
    } while (['queued', 'running', 'cancelling'].includes(job.state));
    if (path === 'jobs') report.jobs.push({ tag, ...job });
    else report.runs.push({ tag, ...job });
    save();
    assert.equal(job.state, 'succeeded', job.error || tag);
    return job;
  } finally {
    q.off(queued.id, note);
  }
}
try {
  const caps = (await api('capabilities')).training;
  assert.ok(caps.available && !caps.simulated, caps.reason || 'unavailable');
  execFileSync(pythonPath(root), [join(root, 'scripts/training_fixture.py'), fixture], { env: workerEnv() });
  const records = read(join(fixture, 'items.json'));
  const items = [];
  for (const { file, caption, split } of records) {
    const asset_id = await upload(join(fixture, file));
    items.push({ asset_id, caption, split });
  }
  const data = await api('training/datasets', { name: '아이콘 검증', trigger: 'taviko', items });
  assert.equal(data.count, 12);
  const run = await execute(
    'training/runs',
    { dataset_id: data.id, seed: 42, epochs: full ? 25 : 1 },
    'pilot',
  );
  assert.deepEqual(
    run.checkpoints.map((c) => c.step),
    full ? [100, 200, 300] : [4, 8, 12],
  );
  for (const cp of run.checkpoints) {
    assert.equal(cp.changed_layers, 224);
    const a = await api('loras', { run_id: run.id, step: cp.step, name: '검증 ' + cp.step });
    assert.equal(a.sha256, cp.adapter_sha256);
    report.adapters.push(a);
    save();
  }
  const [early, middle, final] = report.adapters;
  const make = async (tag, i, seed, adapter, scale = 0.8, other = {}) => {
    const job = await execute(
      'jobs',
      {
        profile: 'base',
        width: 512,
        height: 512,
        seed,
        prompt: items[i].caption,
        ...(adapter ? { lora_id: adapter.id, lora_scale: scale } : {}),
        ...other,
      },
      tag,
    );
    assert.equal(job.metrics.lora_layers, adapter ? 224 : 0);
    return job.outputs[0].id;
  };
  const seeds = full ? [42, 43] : [42];
  const indices = full ? [12, 13, 14] : [12];
  const mask = await upload(join(fixture, 'mask.png'));
  const edits = [];
  for (const [i, name] of ['pond', 'spring', 'train'].entries()) {
    if (!full && i) break;
    const asset = await upload(join(root, 'dashboard/examples', name + '.png'));
    edits.push({
      mode: 'edit',
      references: [asset],
      mask,
      prompt: 'taviko, replace the center with ' + items[12 + i].caption.split(' of ')[1] + ' icon',
    });
  }
  for (const [tag, a] of [
    ['plain', null],
    ['early', early],
    ['middle', middle],
    ['final', final],
  ]) {
    if (tag === 'early' || tag === 'middle') {
      await make(tag, 12, 42, a);
      if (tag === 'early') await make('scale', 12, 42, a, 0.4);
      continue;
    }
    for (const i of indices) for (const seed of seeds) await make(tag + '-' + i + '-' + seed, i, seed, a);
    for (const [i, edit] of edits.entries()) await make(tag + '-edit-' + i, 12 + i, 42, a, 0.8, edit);
  }
  await make('restored', 12, 42, null);
  if (full) {
    await make('turbo', 12, 42, null, 0.8, { profile: 'turbo' });
    await execute(
      'jobs',
      { profile: 'omni', prompt: 'A lighthouse on an island.', mode: 'enhance' },
      'enhance',
    );
    await execute(
      'jobs',
      { profile: 'omni', prompt: 'A lighthouse on an island.', seed: 42, width: 512, height: 512 },
      'omni',
    );
  }
} finally {
  db.revoke(key.id);
  s.close();
  s.closeAllConnections();
  await q.shutdown();
  db.db.close();
}
execFileSync(pythonPath(root), [join(root, 'scripts/measure_training.py'), folder], {
  env: workerEnv(),
  stdio: 'inherit',
});
