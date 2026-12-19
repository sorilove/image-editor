import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Job } from '../server/store.js';

const temp = mkdtempSync(join(tmpdir(), 'atelier-test-'));
process.env.ATELIER_DEV = '1';
process.env.ATELIER_DEV_DATA = temp;
process.env.ATELIER_DATA = join(temp, 'must-not-use');
delete process.env.ATELIER_OMNI_ENHANCER;
const { Store, root, data } = await import('../server/store.js');
const { Queue } = await import('../server/queue.js');
const { application } = await import('../server/http.js');
const { runtimeErrors, reason, defaultEnhancer, missingQuotes } = await import('../server/policy.js');
const db = new Store(),
  fixture = join(root, 'tests/fixture.py'),
  queue = new Queue(db, fixture, 1000);
const server = application(db, queue);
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
test('loopback, token revocation and cross-site boundaries', async () => {
  assert.equal((await fetch(endpoint + 'health')).status, 401);
  assert.equal(data, temp);
  const health = await (await call('health')).json();
  assert.equal(health.ready, true);
  assert.equal(health.simulated, true);
  const cap = await (await call('capabilities')).json();
  assert.equal(cap.simulated, true);
  assert.ok(cap.profiles.every((p: any) => p.engine === 'preview' && !p.tested.length));
  assert.equal((await call('health', { headers: { Origin: 'https://example.org' } })).status, 403);
  assert.equal((await call('tokens')).status, 403);
  const agent = db.issue('ephemeral');
  assert.ok(db.revoke(agent.id));
  assert.equal((await call('jobs', { headers: { Authorization: 'Bearer ' + agent.token } })).status, 401);
  assert.ok(!JSON.stringify(db.tokens()).includes(key.token));
});
test('strict options, damaged images, external paths and per-model failure', async () => {
  for (const patch of [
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
  assert.ok(events.some((e) => e.progress?.step === 1));
  const j = events.at(-1)!;
  assert.equal(j.state, 'succeeded');
  assert.equal(j.model.engine, 'preview');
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
  assert.equal((await done(edit)).at(-1)?.state, 'succeeded');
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
  assert.equal(preview.enhancement?.id, 'heretic');
  assert.equal(preview.enhancement?.layers, 59);
  assert.deepEqual(preview.enhancement?.missing_quotes, []);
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
