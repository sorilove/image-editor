// Run explicitly with a dashboard job ID. Uses a short-lived key and repeats exactly one job.
import { Store } from '../dist/server/store.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const id = process.argv[2];
assert.match(id || '', /^job_[0-9a-f]{32}$/);
const db = new Store();
const { id: key, token } = db.issue('local-validation');
const base = 'http://127.0.0.1:3738/v1/';
const request = (path, body, idem) =>
  fetch(base + path, {
    headers: {
      Authorization: 'Bearer ' + token,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(idem ? { 'Idempotency-Key': idem } : {}),
    },
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
  });
async function submit(params, idem) {
  const res = await request('jobs', params, idem);
  if (!res.ok) throw Error(await res.text());
  return res.json();
}
async function watch(job) {
  const r = await request('jobs/' + job.id + '/events');
  assert.equal(r.status, 200);
  const lines = await r.text();
  const list = lines
    .split('\n')
    .filter((s) => s.startsWith('data: '))
    .map((s) => JSON.parse(s.slice(6)));
  console.log(job.id, list.map((e) => e.progress?.event || e.state).join(' '));
  return list.at(-1);
}
try {
  const original = await (await request('jobs/' + id)).json();
  assert.equal(original.request.prompt_mode, 'direct');
  const idem = randomUUID();
  const task = await submit(original.request, idem);
  const again = await submit(original.request, idem);
  assert.equal(task.id, again.id);
  const cancelled = await submit({ prompt: 'A ceramic teapot on a table.' }, randomUUID());
  assert.equal((await (await request('jobs/' + cancelled.id + '/cancel', {})).json()).state, 'cancelled');
  console.log('idempotent', task.id, 'initial state', task.state, 'queued cancellation passed');
  const [a, b] = await Promise.all([watch(original), watch(task)]);
  assert.equal(a.state, 'succeeded');
  assert.equal(b.state, 'succeeded');
  assert.equal(a.request.prompt, b.applied_prompt);
  assert.equal(a.applied_prompt, b.applied_prompt);
  assert.ok(a.ended <= b.started);
  const get = async (job) =>
    Buffer.from(await (await request('assets/' + job.outputs[0].id)).arrayBuffer());
  const [first, second] = await Promise.all([get(a), get(b)]);
  assert.equal(first.readUInt32BE(), 0x89504e47);
  const report = {
    ui: a,
    api: b,
    same_prompt: true,
    identical_png: first.equals(second),
    bytes: [first.length, second.length],
  };
  writeFileSync('data/validation/agent-ui-report.json', JSON.stringify(report, null, 2));
  console.log('same direct prompt', true, 'identical PNG', report.identical_png, 'bytes', report.bytes);
} finally {
  db.revoke(key);
  db.db.close();
}
