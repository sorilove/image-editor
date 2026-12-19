// Start the real server with outbound connections blocked. Run only with the regular server stopped.
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
process.umask(0o077);
const dir = resolve('data/validation/offline');
mkdirSync(dir, { recursive: true });
process.env.ATELIER_DATA = dir;
const { Store } = await import('../dist/server/store.js');
const db = new Store();
assert.equal(db.pending().length, 0, 'Check pending jobs in the validation folder first');
const auth = db.issue('offline-test');
const base = 'http://127.0.0.1:3738/v1/';
const sandboxPolicy = '(version 1)(allow default)(deny network-outbound (remote ip "*:*"))';
const server = spawn(
  '/usr/bin/sandbox-exec',
  ['-p', sandboxPolicy, process.execPath, 'dist/server/main.js'],
  { stdio: 'inherit' },
);
const stopped = once(server, 'exit');
const headers = { Authorization: 'Bearer ' + auth.token };
const events = [];
async function job(body) {
  const response = await fetch(base + 'jobs', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const initial = await response.json();
  assert.equal(response.status, 202, JSON.stringify(initial));
  const url = base + 'jobs/' + initial.id;
  let j = initial;
  while (['running', 'queued'].includes(j.state)) {
    await sleep(1500);
    j = await (await fetch(url, { headers })).json();
  }
  console.log(j.state, j.request.mode, j.metrics?.seconds, j.error || '');
  events.push(j);
  assert.equal(j.state, 'succeeded');
  if (body.mode !== 'enhance') assert.equal(j.applied_prompt, body.prompt);
  for (const a of j.outputs) {
    const download = await fetch(base + 'assets/' + a.id, { headers });
    const b = Buffer.from(await download.arrayBuffer());
    assert.equal(b.readUInt32BE(), 0x89504e47);
    assert.equal(b.readUInt32BE(16), a.width);
    assert.equal(b.readUInt32BE(20), a.height);
    assert.equal(b.length, a.bytes);
    assert.ok(readFileSync(join(dir, 'outputs', a.id + '.png')).equals(b));
  }
  return j;
}
try {
  for (let n = 0; n < 100; n++) {
    if (server.exitCode !== null) throw Error('Test server failed to start');
    if (existsSync(join(dir, 'server.pid')) && Number(readFileSync(join(dir, 'server.pid'))) == server.pid)
      break;
    await sleep(100);
  }
  assert.equal(Number(readFileSync(join(dir, 'server.pid'))), server.pid);
  const status = await fetch(base + 'health', { headers });
  assert.equal((await status.json()).ready, true);
  const generation = await job({
    mode: 'generate',
    prompt:
      'A small yellow ceramic mug, blue tiled table, beige wall, sunlit product photograph, no letters.',
    seed: 101,
    count: 2,
    width: 512,
    height: 512,
  });
  assert.deepEqual(
    generation.outputs.map((x) => x.seed),
    [101, 102],
  );
  const references = [generation.outputs[0].id];
  const instruction = 'Change the yellow mug to bright red. Preserve its shape and keep the blue table.';
  const rewritten = await job({ mode: 'enhance', prompt: instruction, references });
  assert.ok(rewritten.applied_prompt.length);
  const edit = await job({
    mode: 'edit',
    prompt: instruction,
    references,
    strength: 0.8,
    width: 512,
    height: 512,
    seed: 101,
  });
  assert.equal(edit.outputs.length, 1);
  console.log('PASS: local server, two seeds, prompt review, edit and downloads');
} finally {
  db.revoke(auth.id);
  db.db.close();
  writeFileSync(join(dir, 'report.json'), JSON.stringify(events, null, 2));
  if (server.exitCode === null) server.kill('SIGTERM');
  await stopped;
}
