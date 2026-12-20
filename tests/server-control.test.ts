import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { listenForStop } from '../scripts/server-control.js';
import { root } from '../server/store.js';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'atelier-stop-'));
  const pid = join(dir, 'server.pid');
  writeFileSync(pid, String(process.pid));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stop = () => promisify(execFile)(process.execPath, ['scripts/manage.mjs', 'stop'], {
    cwd: root,
    env: { ...process.env, ATELIER_DEV: '0', ATELIER_DATA: join(dir, 'empty'), ATELIER_DEV_DATA: dir },
    timeout: 5000,
  });
  return { dir, pid, stop };
}

test('stop finds the preview server, waits for cleanup and can be repeated', async (t) => {
  const { dir, pid, stop } = fixture(t);
  let requests = 0;
  const release = listenForStop(root, dir, () => {
    requests++;
    rmSync(pid);
    release();
  });
  try {
    assert.match((await stop()).stdout, /Atelier를 종료했습니다/);
    assert.equal(requests, 1);
    assert.deepEqual(readdirSync(dir), []);
    assert.match((await stop()).stdout, /이미 종료되었습니다/);
  } finally {
    release();
  }
});

test('a live PID alone or a control file from another project cannot authorize stop', async (t) => {
  const { dir, stop } = fixture(t);
  await assert.rejects(stop(), /Ctrl\+C/);
  const release = listenForStop(dir, dir, () => assert.fail('unrelated server'));
  try {
    await assert.rejects(stop(), /Ctrl\+C/);
    assert.deepEqual(readdirSync(dir).sort(), ['server.control', 'server.pid']);
  } finally {
    release();
  }
});
