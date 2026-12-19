import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { backend, chooseEngine, pythonPath, referenceBudget, runtimeFile, workerEnv } from '../scripts/platform.js';
import { loadCatalog } from '../server/policy.js';
import { root, hash } from '../server/store.js';

test('Python and GPU selection across platforms', () => {
  assert.equal(pythonPath('root', 'win32'), join('root', '.venv', 'Scripts', 'python.exe'));
  assert.equal(pythonPath('root', 'linux'), join('root', '.venv', 'bin', 'python'));
  assert.equal(backend('win32', 'x64'), 'cuda');
  assert.equal(backend('win32', 'arm64'), null);
  const gpu = 'GPU 0: NVIDIA GeForce RTX 3090';
  assert.equal(chooseEngine('cuda', gpu, 'CUDA UMD Version: 13.4'), true);
  assert.equal(chooseEngine('cuda', gpu, 'CUDA Version: 13.0'), true);
  assert.equal(chooseEngine('cuda', gpu, 'CUDA Version: 12.9'), false);
  assert.equal(chooseEngine('cuda', 'No devices were found', 'CUDA Version: 13.0'), false);
  assert.equal(chooseEngine(null, gpu, 'CUDA Version: 13.0'), false);
  assert.equal(chooseEngine('metal', '', ''), true);
  assert.equal(referenceBudget('24576\r\n'), 512);
  assert.equal(referenceBudget('32768'), 1024);
  assert.equal(referenceBudget(''), 1024);
  assert.equal(backend('darwin', 'x64'), null);
  assert.equal(backend('darwin', 'arm64'), 'metal');
  assert.equal(backend('linux', 'x64'), 'cuda');
  assert.equal(workerEnv().ATELIER_TOKEN, undefined);
});

test('download, resume, sharing, offline verification and scoped repairs without model weights', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), '모델 테스트 '));
  t.after(() => rmSync(dir, { force: true, recursive: true, maxRetries: 3 }));
  mkdirSync(join(dir, 'scripts'));
  const script = join(dir, 'scripts', 'models.py');
  copyFileSync(join(root, 'scripts', 'models.py'), script);
  const run = (...args: string[]) =>
    promisify(execFile)(pythonPath(root), [script, ...args], { env: workerEnv(), timeout: 30000 });

  const files = new Map<string, Buffer>();
  const requests: string[] = [];
  const ranges: number[] = [];
  const server = createServer((req, res) => {
    const body = files.get(req.url!);
    if (!body) return res.writeHead(404).end();
    requests.push(req.url!);
    const offset = Number(req.headers.range?.match(/^bytes=(\d+)-$/)?.[1] || 0);
    if (offset) ranges.push(offset);
    if (offset) res.writeHead(206, { 'Content-Range': `bytes ${offset}-${body.length - 1}/${body.length}` });
    res.end(body.subarray(offset));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const item = (path: string, text: string) => {
    const key = '/' + files.size;
    files.set(key, Buffer.from(text));
    return { path, url: base + key, sha256: hash(text), size: Buffer.byteLength(text) };
  };
  const shared = item('encoder/nested.json', 'shared data');
  const adapter = item('omni.safetensors', 'test only');
  const sums = item('SHA256SUMS', adapter.sha256 + '  ' + adapter.path + '\n');
  const rewrite = item('loras/adapter.safetensors', 'rewrite sample');
  const omni = 'loras/omni-v0.1';
  const heretic = 'rewriters/qwen3vl-heretic';
  const contents = {
    'turbo-q8': { files: [shared] },
    'base-q8': { files: [shared] },
    [omni]: { files: [adapter, sums] },
    'licenses/turbo': { files: [item('LICENSE', 'license')] },
    'licenses/base': { files: [item('LICENSE', 'license')] },
  };
  writeFileSync(join(dir, 'models.lock.json'), JSON.stringify(contents));
  writeFileSync(join(dir, 'rewriters.lock.json'), JSON.stringify({ [heretic]: { files: [rewrite] } }));
  const catalog = loadCatalog(dir);
  const local = (group: string, path: string) => join(dir, 'models', group, path);
  mkdirSync(local('turbo-q8', 'encoder'), { recursive: true });
  writeFileSync(local('turbo-q8', shared.path + '.part'), 'sha');
  await run();
  assert.deepEqual(ranges, [3]);
  assert.equal(requests.length, 4);
  assert.equal(readFileSync(local('base-q8', shared.path), 'utf8'), 'shared data');
  assert.equal(catalog.image('turbo'), null);
  assert.equal(catalog.image('omni'), null);
  assert.match(catalog.enhancer('heretic')!, /models:rewriters/);
  assert.equal(catalog.enhancer('builtin'), null);
  await run('--rewriters');
  assert.equal(catalog.enhancer('heretic'), null);
  await run('--verify');
  await run('--rewriters', '--verify');
  assert.equal(requests.length, 5);

  rmSync(local(omni, adapter.path));
  assert.match(catalog.image('omni')!, /omni/);
  writeFileSync(local(omni, adapter.path), 'broken');
  assert.match(catalog.image('omni')!, /omni/);
  assert.equal(catalog.image('turbo'), null);
  assert.equal(catalog.image('base'), null);
  // Same byte count as the original: only the digest can detect the change.
  writeFileSync(local(omni, adapter.path), 'bad data!');
  await assert.rejects(run('--verify'), /Corrupt or missing/);
  await run();
  assert.equal(catalog.image('omni'), null);
  rmSync(local(heretic, rewrite.path));
  writeFileSync(local(heretic, rewrite.path), 'damaged');
  assert.match(catalog.enhancer('heretic')!, /models:rewriters/);
  assert.equal(catalog.image('omni'), null);
  assert.equal(catalog.enhancer('builtin'), null);
  await run('--rewriters');
  assert.equal(catalog.enhancer('heretic'), null);
  assert.equal(requests.length, 7);
});

test('selected Conda interpreter is scoped to this project and OS', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'atelier '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.runtime'));
  const python = join(dir, 'image-editor', 'python.exe');
  writeFileSync(runtimeFile(dir, 'win32'), JSON.stringify({ python, engine: true }));
  assert.equal(pythonPath(dir, 'win32'), python);
  assert.equal(pythonPath(dir, 'linux'), join(dir, '.venv', 'bin', 'python'));
});
