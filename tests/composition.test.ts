import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import type { Asset, Job } from '../server/store.js';
import type { Composition, Feature } from '../dashboard/composition-types.js';
import { align } from '../dashboard/pose.js';

const temp = mkdtempSync(join(tmpdir(), 'atelier-comp-'));
process.env.ATELIER_DEV = '1';
process.env.ATELIER_DEV_DATA = temp;
const { Store, root, pathOf } = await import('../server/store.js');
const { profiles, validate } = await import('../server/policy.js');
const { stepCommand, poseReady } = await import('../server/composition.js');
const { selectEngine } = await import('../server/engines.js');
const { Queue, python } = await import('../server/queue.js');
const { application } = await import('../server/http.js');
const { historyPlan, deleteResults } = await import('../server/history.js');
const db = new Store(),
  queue = new Queue(db);
const server = application(db, queue);
let origin: string;
const auth = { Authorization: 'Bearer ' + db.issue('local tests').token };
let a: Asset, b: Asset, c: Asset;
async function upload(name: string | number) {
  const body =
    typeof name === 'number'
      ? execFileSync(python, [
          '-c',
          'import sys;from PIL import Image;Image.new("L",(' +
            name +
            ',' +
            name +
            '),0).save(sys.stdout.buffer,"PNG")',
        ])
      : readFileSync(join(root, 'dashboard/examples/' + name + '.png'));
  const res = await fetch(origin + '/assets', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'image/png' },
    body,
  });
  assert.equal(res.status, 201);
  return (await res.json()) as Asset;
}
before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1';
  queue.start();
  a = await upload('spring');
  b = await upload('alpha');
  c = await upload('stage');
});
after(async () => {
  server.close();
  server.closeAllConnections();
  await queue.shutdown();
  db.db.close();
  rmSync(temp, { recursive: true, force: true });
});
const feature = (s: Asset): Feature => ({ source: s.id, role: 'item', method: 'blend' });
function plan(): Composition {
  return { version: 1, target: a.id, mode: 'staged', elements: [feature(b), feature(c)] };
}
function data() {
  return {
    mode: 'edit',
    prompt: 'test',
    profile: 'omni-turbo-8',
    references: [b.id, a.id, c.id],
    seed: 715,
    count: 1,
    width: 512,
    height: 512,
    composition: plan(),
  };
}
function post(body: unknown, key?: string) {
  return fetch(origin + '/jobs', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
    body: JSON.stringify(body),
  });
}
async function run(body: unknown, key?: string) {
  const res = await post(body, key);
  const j = (await res.json()) as Job;
  assert.equal(res.status, 202, JSON.stringify(j));
  const events = await (await fetch(origin + '/jobs/' + j.id + '/events', { headers: auth })).text();
  const last = db.get(j.id)!;
  assert.equal(last.state, 'succeeded', last.error || events.slice(-300));
  return last;
}

test('80 model, engine, LoRA, input count and mask combinations produce consistent stage commands', () => {
  let n = 0;
  for (const profile of profiles)
    for (const engine of ['mlx', 'pytorch'] as const)
      for (const personal of [true, false])
        for (const count of [2, 3])
          for (const masked of [true, false]) {
            const raw = data();
            raw.references.length = count;
            raw.composition.elements.length = count - 1;
            const params = validate(
              {
                ...raw,
                profile,
                mask: masked ? a.id : undefined,
                lora_id: personal ? 'lora_' + 'a'.repeat(32) : undefined,
                lora_scale: personal ? 0.48 : undefined,
              },
              db,
            );
            const choice = selectEngine(engine, 'cuda', () => null);
            assert.equal(choice.id, engine);
            const job: Job = {
              id: 'test',
              request: { ...params, engine: choice.id },
              model: { engine_id: choice.id },
              created: 0,
              state: 'queued',
              outputs: [],
            };
            const cmd = stepCommand(job, db);
            assert.equal(params.references[0], a.id);
            assert.equal(params.profile, profile);
            assert.equal(!!params.mask, masked);
            assert.equal(cmd.enabled, personal);
            assert.equal(cmd.scale, personal ? 0.48 : undefined);
            assert.equal(cmd.parts, count - 1);
            n++;
          }
  assert.equal(n, 80);
});

test('normalizes target, pins each input and saves reusable intermediate canvases', async () => {
  const req = data();
  req.composition.elements[0].role = 'top';
  req.composition.elements[1].role = 'pattern';
  const first = await run({ ...req, edit_size: 'fast', restore_size: true, count: 2 }, 'compose-1');
  assert.equal(first.request.references[0], a.id);
  assert.equal(first.outputs.length, 2);
  assert.equal(first.outputs[0].width, a.width);
  assert.equal(first.stages?.length, 2);
  assert.equal(first.stages![0].outputs.length, 2);
  assert.equal(first.stages![0].work_width, 512);
  assert.equal(first.stages![0].outputs[0].width, 512);
  assert.ok(existsSync(pathOf(first.stages![0].outputs[0])));
  assert.match(first.stages![0].applied_prompt, /only the top/);
  assert.match(first.stages![1].applied_prompt, /pattern/);
  req.composition.elements[1].note = 'yellow buttons';
  assert.equal(
    (await post({ ...req, edit_size: 'fast', restore_size: true, count: 2 }, 'compose-1')).status,
    409,
  );
  req.composition.resume = { job: first.id, step: 1 };
  const second = await run({ ...req, edit_size: 'fast', restore_size: true, count: 2 });
  assert.deepEqual(second.stages![0], first.stages![0]);
  assert.match(second.stages![1].applied_prompt, /yellow buttons/);
  assert.equal(historyPlan(db, queue.training, first.id).preview.protected_files, 2);
  assert.equal(historyPlan(db, queue.training, second.id).preview.files, 2);
  req.composition.elements[0].source = c.id;
  assert.equal((await post({ ...req, edit_size: 'fast', restore_size: true, count: 2 })).status, 400);
});

test('combined prompts, exact paste, output protection and retry from a failed stage', async () => {
  const req = data();
  req.composition.mode = 'together';
  const j = await run(req);
  assert.equal(j.stages?.length, 1);
  assert.match(j.applied_prompt!, /Image 3/);
  assert.equal(j.stages![0].dimensions?.length, 3);
  req.composition.mode = 'staged';
  req.composition.elements = [
    { ...feature(b), method: 'paste', placement: { x: 0.45, y: 0.7, width: 0.3, angle: 5 } },
  ];
  const pasted = await run(req);
  assert.equal(pasted.stages![0].used_model, false);
  const follow = data();
  follow.references = [a.id, pasted.outputs[0].id];
  follow.composition.elements = [feature(pasted.outputs[0])];
  await run(follow);
  assert.equal(historyPlan(db, queue.training, pasted.id).preview.protected_files, 1);
  const continuation = data();
  continuation.composition.elements[1] = { ...feature(b), target_mask: (await upload(a.width)).id };
  const bad = await post(continuation);
  const job = (await bad.json()) as Job;
  await (await fetch(origin + '/jobs/' + job.id + '/events', { headers: auth })).text();
  const first = db.get(job.id)!;
  assert.equal(first.state, 'failed');
  assert.equal(first.stages?.length, 1);
  continuation.composition.elements[1] = feature(b);
  continuation.composition.resume = { job: first.id, step: 1 };
  const second = await run(continuation);
  assert.deepEqual(second.stages![0], first.stages![0]);
});

test('rejects foreign IDs, forbidden paths, conflicting roles, wrong-size masks and malformed joints', async () => {
  const bad: unknown[] = [
    { source: a.id },
    { source: 'C:/other.png' },
    { source_mask: 'x' },
    { role: '__proto__' },
    { target_mask: 'asset_' + '0'.repeat(32) },
    { method: 'paste', placement: { x: 0, y: 3, angle: 0, width: 1 } },
    { joints: [[1, 2, 3]] },
    { note: 'x'.repeat(301) },
    { source_path: 'x' },
  ];
  for (const change of bad) {
    const req = data();
    Object.assign(req.composition.elements[0], change);
    assert.equal((await post(req)).status, 400, JSON.stringify(change));
  }
  const conflict = data();
  conflict.composition.elements.forEach((e) => (e.role = 'pose'));
  assert.equal((await post(conflict)).status, 400);
  const badMask = data();
  badMask.composition.protect = (await upload(512)).id;
  assert.equal((await post(badMask)).status, 400);
  const locate = await run({
    mode: 'enhance',
    enhancer: 'builtin',
    locate: true,
    references: [a.id],
    prompt: 'door',
  });
  assert.deepEqual(locate.located, [0.2, 0.2, 0.8, 0.8]);
});

test('whole-job file deletion includes private checkpoints and protects borrowed files', async () => {
  const j = await run(data());
  const checkpoint = j.stages![0].outputs[0];
  const only = historyPlan(db, queue.training, j.id, j.outputs[0].id);
  assert.equal(only.preview.files, 1);
  const all = historyPlan(db, queue.training, j.id);
  assert.equal(all.preview.files, 2);
  const result = deleteResults(db, all);
  assert.equal(result.deleted_files, 2);
  assert.ok(!existsSync(pathOf(checkpoint)));
  assert.ok(existsSync(pathOf(a)) && existsSync(pathOf(b)));
});

test('cancelling during the next step preserves only completed stages and the same seed', async () => {
  const req = data();
  const response = await post(req);
  const accepted = (await response.json()) as Job;
  const ended = new Promise<Job>((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('cancel did not complete')), 15000);
    const watch = (updated: Job) => {
      if (updated.state === 'running' && updated.progress?.part === 1 && updated.progress.event === 'step') {
        queue.cancel(updated);
      } else if (['succeeded', 'cancelled', 'failed'].includes(updated.state)) {
        clearTimeout(timeout);
        queue.off(accepted.id, watch);
        resolve(updated);
      }
    };
    queue.on(accepted.id, watch);
  });
  const cancelled = await ended;
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.stages?.length, 1);
  assert.equal(cancelled.outputs.length, 0);
  req.composition.resume = { job: cancelled.id, step: 1 };
  const resumed = await run(req);
  assert.equal(resumed.outputs[0].seed, req.seed);
  assert.deepEqual(cancelled.stages?.[0].outputs, resumed.stages?.[0].outputs);
  assert.equal((await post({ ...req, seed: 816 })).status, 400);
});

test('body alignment respects image aspect and target torso', () => {
  const src = Array.from({ length: 17 }, (): [number, number, number] => [0.4, 0.5, 1]);
  const dst = Array.from({ length: 17 }, (): [number, number, number] => [0.6, 0.6, 1]);
  src[5][1] = src[6][1] = 0.2;
  dst[5][1] = dst[6][1] = 0.3;
  const points = align(src, a, { ...b, width: 512 }, dst);
  assert.ok(Math.abs(points[5][0] - 0.6) < 0.001);
  assert.ok(Math.abs(points[5][1] - 0.3) < 0.001);
});

test('pose analysis is local and handles a picture without a person', async () => {
  const result = await fetch(origin + '/assets/' + b.id + '/pose', { method: 'POST', headers: auth });
  if (!poseReady()) return assert.equal(result.status, 503);
  assert.equal(result.status, 200);
  const people = (await result.json()) as { people: number[][][]; width: number };
  assert.equal(people.width, b.width);
  assert.deepEqual(people.people, []);
});
