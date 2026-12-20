// Local GPU smoke test. Uses an isolated database and never writes to the dashboard library.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, openAsBlob, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const root = resolve(import.meta.dirname, '..');
mkdirSync(join(root, 'output'), { recursive: true });
const folder = mkdtempSync(join(root, 'output/omni-turbo-'));
console.log(folder);
process.env.ATELIER_DATA = join(folder, 'local');
process.env.ATELIER_DEV = '0';
const { Store, hash } = await import('../dist/server/store.js');
const { Queue } = await import('../dist/server/queue.js');
const { application } = await import('../dist/server/http.js');
const db = new Store();
const queue = new Queue(db);
const server = application(db, queue);
const key = db.issue('isolated smoke test');
server.listen(0, '127.0.0.1');
await once(server, 'listening');
queue.start();
const address = 'http://127.0.0.1:' + server.address().port + '/v1/';
async function api(path, body, method = body ? 'POST' : 'GET') {
  const response = await fetch(address + path, {
    method,
    redirect: 'error',
    headers: {
      Authorization: 'Bearer ' + key.token,
      'Content-Type': body instanceof Blob ? 'application/octet-stream' : 'application/json',
    },
    body: body instanceof Blob ? body : JSON.stringify(body),
  });
  if (!response.ok) throw Error(await response.text());
  return path.startsWith('assets/') ? Buffer.from(await response.arrayBuffer()) : response.json();
}
const report = [];
const imported = [];
async function register(file, name) {
  const result = await api('loras/import?name=' + name, await openAsBlob(file));
  assert.equal(result.source, 'external');
  imported.push(result.id);
  return { lora_id: result.id, lora_scale: 0.8 };
}
async function run(profile, label, settings = {}) {
  const request = {
    profile,
    seed: 101,
    width: 512,
    height: 512,
    prompt: 'One yellow ceramic mug with a handle on a light blue table. Simple clean studio photo.',
    ...settings,
  };
  let job = await api('jobs', request);
  const deadline = Date.now() + 900000;
  while (['queued', 'running'].includes(job.state)) {
    assert(Date.now() < deadline, 'GPU test timed out');
    await sleep(400);
    job = await api('jobs/' + job.id);
  }
  assert.equal(job.state, 'succeeded', job.error || label);
  const m = job.metrics;
  const tag = profile + '-' + label;
  assert.equal(m.applied_engine, job.model.engine_id);
  assert.equal(m.compute_precision, job.model.compute_precision);
  assert.equal(m.lora_layers, 224);
  assert.equal(m.omni_scale, request.omni_scale ?? 1);
  assert.equal(m.turbo_sha256, job.model.turbo_adapter?.sha256);
  if (request.lora_id) {
    assert.equal(m.personal_layers, job.model.adapter.layers);
    assert.equal(m.lora_scale, request.lora_scale);
  }
  const row = { tag, ...m };
  if (job.request.mode === 'enhance') {
    assert.equal(job.enhancement.id, 'heretic');
    assert.equal(job.enhancement.layers, 59);
  } else {
    assert.equal(m.steps, job.model.steps);
    assert.equal(m.cfg, job.model.cfg);
    const png = await api('assets/' + job.outputs[0].id);
    assert.equal(png.readUInt32BE(16), request.width);
    assert.equal(png.readUInt32BE(20), request.height);
    row.png = hash(png);
    writeFileSync(join(folder, tag + '.png'), png);
  }
  report.push(row);
  writeFileSync(join(folder, 'results.json'), JSON.stringify(report, null, 2));
  console.log(tag, m.seconds + 's', (m.peak_bytes / 1024 ** 3).toFixed(2) + 'GiB', m.personal_layers ?? 0);
  return { asset: job.outputs[0]?.id, png: row.png };
}
try {
  const caps = await api('capabilities');
  assert(!caps.simulated);
  const personal = process.argv[2] && (await register(process.argv[2], 'test'));
  const partial = process.argv[3] && (await register(process.argv[3], 'partial'));
  for (const profile of ['omni-turbo-8', 'omni-turbo-4']) {
    const plain = await run(profile, 'generate');
    const edit = {
      mode: 'edit',
      references: [plain.asset],
      prompt: 'Change the yellow mug to a red mug. Keep the table and composition unchanged.',
    };
    const edited = await run(profile, 'edit', edit);
    assert.notEqual(plain.png, edited.png);
    if (personal) {
      const adapted = await run(profile, 'lora', personal);
      const weak = await run(profile, 'weak', { ...personal, lora_scale: 0.35 });
      assert.notEqual(adapted.png, plain.png);
      assert.notEqual(weak.png, adapted.png);
      await run(profile, 'lora-edit', { ...edit, ...personal, omni_scale: 0.85 });
    }
    if (profile === 'omni-turbo-4') {
      if (partial) await run(profile, 'partial', partial);
      const heretic = caps.profiles.find(p => p.profile === profile)?.enhancers.find(e => e.id === 'heretic');
      if (heretic?.available) await run(profile, 'enhance', { ...partial, mode: 'enhance', enhancer: 'heretic' });
      else console.log('문장 보완 검사 생략 ·', heretic?.reason || 'Heretic 사용 불가');
    }
  }
  await run('omni', 'regression', { width: 256, height: 256 });
} finally {
  await queue.shutdown();
  for (const id of imported) await api('loras/' + id, undefined, 'DELETE').catch(() => {});
  server.close();
  server.closeAllConnections();
  db.revoke(key.id);
  db.db.close();
}
