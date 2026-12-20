// Exercise a running local engine. Both jobs remain in the dashboard for review.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Store, data, development } from '../dist/server/store.js';

assert(!development, 'Start the real server first');
const engine = process.argv[2] ?? 'auto';
assert(['auto', 'pytorch', 'mlx'].includes(engine), 'npm run check:images -- auto|pytorch|mlx');
assert(!process.argv[3] || (engine === 'pytorch' && process.argv[3] === 'q8'), 'Only Q8 image models are supported');
const db = new Store();
const auth = db.issue('image-check');
async function request(path, body) {
  const response = await fetch('http://127.0.0.1:3738/v1/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + auth.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
  });
  if (!response.ok) throw Error(await response.text());
  return response;
}

async function run(mode, prompt, references = []) {
  let job = await (await request('jobs', {
    engine, mode, prompt, references, profile: 'turbo', width: 512, height: 512, seed: 101,
  })).json();
  const deadline = Date.now() + 30 * 60_000;
  let last;
  while (['running', 'queued'].includes(job.state)) {
    assert(Date.now() < deadline, 'Job still active. Check the dashboard.');
    const stage = job.progress?.event || job.state;
    if (stage !== last) console.log(mode, job.id, stage);
    last = stage;
    await sleep(1000);
    job = await (await request('jobs/' + job.id)).json();
  }
  assert.equal(job.state, 'succeeded', job.error);
  assert.equal(job.request.engine, engine);
  if (engine !== 'auto') assert.equal(job.model.engine_id, engine);
  assert.equal(job.metrics.applied_engine, job.model.engine_id);
  assert.equal(job.metrics.compute_precision, job.model.compute_precision);
  assert.equal(job.model.bits, 8);
  assert.equal(job.model.text_model, 'q8');
  assert.equal(job.metrics.text_model, 'q8');
  assert.equal(job.model.vae_precision, 'float32');
  if (job.model.engine_id === 'pytorch') {
    assert.equal(job.request.pytorch_precision, 'q8');
    assert.equal(job.model.pytorch_precision, 'q8');
    assert.equal(job.metrics.pytorch_precision, 'q8');
    assert.equal(job.metrics.q8_layers, 228);
    assert.equal(job.metrics.vae_encode_precision, mode === 'edit' ? 'float32' : undefined);
    assert.equal(job.metrics.vae_decode_precision, 'float32');
  }
  assert.equal(job.metrics.steps, 8);
  const asset = job.outputs[0].id;
  const png = Buffer.from(await (await request('assets/' + asset)).arrayBuffer());
  assert.equal(png.readUInt32BE(0), 0x89504e47);
  assert.equal(png.readUInt32BE(16), 512);
  assert.equal(png.readUInt32BE(20), 512);
  console.log(mode, job.metrics);
  return { asset, png, job };
}

try {
  const health = await (await request('health')).json();
  assert.equal(health.simulated, false);
  assert.equal(health.ready, true);
  const first = await run('generate',
    'A single glossy yellow ceramic coffee mug with a curved handle on the right, centered on a blue tiled table against a plain cream wall, sunlit product photograph, no text.');
  const second = await run('edit',
    'Change the yellow ceramic mug to bright red. Keep the handle, lighting, blue tiled table, wall and framing unchanged.',
    [first.asset]);
  assert(!second.png.equals(first.png));
  const dir = join(data, 'validation', first.job.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'generated.png'), first.png);
  writeFileSync(join(dir, 'edited.png'), second.png);
  writeFileSync(join(dir, 'jobs.json'), JSON.stringify([first.job, second.job], null, 2));
  console.log(dir);
} finally {
  db.revoke(auth.id);
  db.db.close();
}
