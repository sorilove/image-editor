import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { appPython, backend, chooseEngine, pythonPath, referenceBudget, runtimeFile, supportsTorchInstall,
  torchPython, workerEnv } from '../scripts/platform.js';
import { loadCatalog, manifest } from '../server/policy.js';
import { selectEngine, torchLayoutMatches, torchMemoryMode, torchRestart } from '../server/engines.js';
import { root, hash } from '../server/store.js';

test('Python and GPU selection across platforms', () => {
  assert.equal(pythonPath('root', 'win32'), join('root', '.venv', 'Scripts', 'python.exe'));
  assert.equal(pythonPath('root', 'linux'), join('root', '.venv', 'bin', 'python'));
  assert.equal(backend('win32', 'x64'), 'cuda');
  assert.equal(backend('win32', 'arm64'), null);
  const gpu = 'GPU 0: NVIDIA GeForce RTX 3090';
  assert.equal(supportsTorchInstall(gpu, 'CUDA UMD Version: 13.4', '8.6'), true);
  assert.equal(supportsTorchInstall(gpu, 'CUDA Version: 12.8', '8.0'), true);
  assert.equal(supportsTorchInstall(gpu, 'CUDA Version: 12.7', '8.9'), false);
  assert.equal(supportsTorchInstall(gpu, 'CUDA Version: 13.0', '7.5'), false);
  assert.equal(supportsTorchInstall('', 'CUDA Version: 13.0', '8.6'), false);
  assert.notEqual(torchPython('root', 'win32'), pythonPath('root', 'win32'));
  assert.ok(torchPython('root', 'linux').endsWith(join('bin', 'python')));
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
  if (process.platform === 'win32') {
    assert.ok(workerEnv().ProgramFiles);
    assert.equal(workerEnv().ProgramFiles, process.env.ProgramFiles);
  }
});

test('CUDA prefers PyTorch and Metal prefers MLX, with fallback only in automatic mode', () => {
  assert.equal(selectEngine('auto', 'cuda', () => null).id, 'pytorch');
  assert.equal(selectEngine('auto', 'metal', () => null).id, 'mlx');
  const missing = (id: string) => id === 'pytorch' ? 'missing CUDA model' : null;
  assert.deepEqual(selectEngine('auto', 'cuda', missing), { id: 'mlx', reason: null });
  assert.match(selectEngine('pytorch', 'cuda', missing).reason!, /missing CUDA model/);
  assert.equal(selectEngine('mlx', 'cuda', () => null).id, 'mlx');
  assert.match(selectEngine('auto', 'cuda', id => id + ' failed').reason!, /pytorch failed.+mlx failed/);
});

test('both engines share each encoder and apply the same Heretic adapter', () => {
  const spec = (engine: 'pytorch' | 'mlx', id: 'builtin' | 'heretic', text: 'q8' | 'bf16' = 'q8') =>
    manifest('omni-turbo-4', id, 1, undefined, undefined, engine, text).enhancer!;
  for (const text of ['q8', 'bf16'] as const) {
    assert.deepEqual(spec('pytorch', 'builtin', text), spec('mlx', 'builtin', text));
    assert.deepEqual(spec('pytorch', 'heretic', text), spec('mlx', 'heretic'));
  }
  assert.notEqual(spec('pytorch', 'builtin', 'q8').sha256, spec('mlx', 'builtin', 'bf16').sha256);
  assert.equal(spec('pytorch', 'builtin').sha256,
    manifest('turbo', 'builtin', 1, undefined, undefined, 'pytorch').enhancer?.sha256);
  assert.deepEqual(spec('pytorch', 'heretic'), spec('mlx', 'heretic'));
  assert.equal(spec('pytorch', 'heretic').layers, 59);
  assert.equal(spec('pytorch', 'builtin').layers, 0);
});

test('PyTorch defaults to auto and preserves explicit choices from old clients', async () => {
  assert.equal(torchMemoryMode({}), 'auto');
  assert.equal(torchMemoryMode({ gpu_memory_saver: true }), 'memory');
  assert.equal(torchMemoryMode({ gpu_memory_saver: false }), 'speed');
  for (const mode of ['auto', 'memory', 'speed'] as const) assert.equal(torchMemoryMode({ gpu_memory_mode: mode }), mode);
  await promisify(execFile)(pythonPath(root), [join(root, 'tests', 'memory_plan.py')], { env: workerEnv() });
});

test('PyTorch can reload a layout and then retry OOM once without changing edit inputs', () => {
  const original = {
    gpu_memory_mode: 'auto' as const, seed: 91, reference_override: 'auto', edit_size: 'auto',
    lora_scale: 0.8, output_paths: ['first', 'second'], width: 1536, height: 1024,
  };
  const reload = { event: 'recycle' as const, edit_available_mib: 12345 };
  const oom = { event: 'memory_retry' as const, edit_available_mib: 6000 };
  const fresh = torchRestart(original, reload);
  assert.throws(() => torchRestart(fresh, reload));
  const retry = torchRestart(fresh, oom);
  assert.deepEqual(retry, { ...original, edit_available_mib: 12345, memory_retry: true });
  assert.throws(() => torchRestart(retry, oom));
  assert.throws(() => torchRestart({ gpu_memory_mode: 'speed' }, oom));
  assert.throws(() => torchRestart({ gpu_memory_mode: 'memory' }, oom));
  const result = {
    load_s: 2, seconds: 4, gpu_memory_mode: 'auto' as const, memory_retry: true,
    resident_blocks: 0, offload: 'sequential' as const,
  };
  assert.equal(torchLayoutMatches('auto', result, true), true);
  assert.equal(torchLayoutMatches('auto', result, false), false);
  const group = { ...result, offload: 'group' as const, memory_retry: false, resident_blocks: 20, group_size: 4 };
  assert.equal(torchLayoutMatches('auto', group, false), true);
  assert.equal(torchLayoutMatches('auto', { ...group, resident_blocks: 32 }, false), false);
  assert.equal(torchLayoutMatches('speed', { ...group, gpu_memory_mode: 'speed' }, false), false);
});

test('model and adapter versions are pinned independently for both image engines', () => {
  for (const profile of ['turbo', 'base', 'omni', 'omni-turbo-4', 'omni-turbo-8'] as const) {
    const mlx = manifest(profile, undefined, 0.7);
    const torch = manifest(profile, undefined, 0.7, undefined, undefined, 'pytorch');
    assert.equal(mlx.bits, 8);
    assert.equal(torch.compute_precision, 'bfloat16');
    assert.equal(torch.bits, 8);
    assert.equal(torch.pytorch_precision, 'q8');
    assert.equal(torch.transformer_sha256?.length, 1);
    assert.equal(torch.repo, profile === 'turbo' ? 'unsloth/Qwen-Image-2.1-Turbo-GGUF' : 'unsloth/Qwen-Image-2.1-GGUF');
    assert.equal(mlx.pytorch_precision, undefined);
    assert.equal(mlx.text_model, 'q8');
    assert.equal(torch.text_model, 'q8');
    assert.equal(mlx.text_sha256, torch.text_sha256);
    assert.match(mlx.vae_sha256, /^[a-f0-9]{64}$/);
    assert.equal(mlx.vae_sha256, torch.vae_sha256);
    const text = (id: 'mlx' | 'pytorch') => manifest(profile, 'builtin', 1, undefined, undefined, id, 'bf16');
    assert.equal(text('mlx').text_sha256, text('pytorch').text_sha256);
    assert.notEqual(text('pytorch').text_sha256, torch.text_sha256);
    assert.equal(text('pytorch').enhancer?.sha256, text('mlx').text_sha256);
    assert.equal(text('pytorch').bits, 8);
    assert.notEqual(torch.revision, mlx.revision);
    assert.match(torch.engine, /^diffusers@/);
    assert.match(mlx.engine, /^mflux@/);
    assert.deepEqual(torch.adapter, mlx.adapter);
    assert.deepEqual(torch.turbo_adapter, mlx.turbo_adapter);
    assert.equal(torch.steps, mlx.steps);
    assert.equal(torch.cfg, mlx.cfg);
    assert.equal(torch.negative_prompt, mlx.negative_prompt);
  }
});

test('decoder strip progress keeps results and resets on a new image or interruption', async () => {
  await promisify(execFile)(pythonPath(root), [join(root, 'tests', 'decoder_progress.py')], {
    env: workerEnv(),
  });
});

test('PyTorch LoRA conversion preserves fused layers and alpha scaling on CPU',
  { skip: !existsSync(torchPython(root)) }, async () => {
    await promisify(execFile)(torchPython(root), [join(root, 'tests/pytorch_adapters.py')], {
      env: workerEnv(), timeout: 180000, windowsHide: true,
    });
  });

test('PyTorch generates text with Qwen3-VL and scopes prompt adapters, references and Korean translation',
  { skip: !existsSync(torchPython(root)) }, async () => {
    await promisify(execFile)(torchPython(root), [join(root, 'tests/pytorch_rewriter.py')], {
      env: workerEnv(), timeout: 180000, windowsHide: true,
    });
  });

test('Diffusers runs a tiny Qwen pipeline on CPU with seeds, reference images, masks and offload',
  { skip: !existsSync(torchPython(root)) }, async () => {
    await promisify(execFile)(torchPython(root), [join(root, 'tests/pytorch_pipeline.py')], {
      env: workerEnv(), timeout: 180000, windowsHide: true,
    });
  });

test('RAM offloading preserves tied weights across text, drawing and decoding phases', async () => {
  await promisify(execFile)(pythonPath(root), [join(root, 'tests', 'ram_offload.py')], { env: workerEnv() });
});

test('editing preserves native pixels, mask geometry and saved size with each method', async () => {
  await promisify(execFile)(pythonPath(root), [join(root, 'tests', 'edit_size.py')], { env: workerEnv() });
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
  const qtext = item('text_encoder/0.safetensors', 'Q8 text');
  const bftext = item('text_encoder/model.safetensors.index.json', 'BF16 text');
  const vae = item('vae/diffusion_pytorch_model.safetensors', 'FP32 VAE');
  const duplicate = item('vae/0.safetensors', 'old copy');
  const adapter = item('omni.safetensors', 'test only');
  const fast = item('8.safetensors', '8 step');
  const faster = item('4.safetensors', '4 step');
  const sums = item('SHA256SUMS', [adapter, fast, faster].map((a) => a.sha256 + '  ' + a.path + '\n').join(''));
  const rewrite = item('loras/adapter.safetensors', 'rewrite sample');
  const omni = 'loras/omni-v0.1';
  const heretic = 'rewriters/qwen3vl-heretic';
  const contents = {
    'turbo-q8': { files: [shared, duplicate, qtext] },
    'base-q8': { files: [shared, duplicate, qtext] },
    [omni]: { files: [adapter, sums] },
    'licenses/turbo': { files: [item('LICENSE', 'license')] },
    'licenses/base': { files: [item('LICENSE', 'license')] },
  };
  writeFileSync(join(dir, 'models.lock.json'), JSON.stringify(contents));
  writeFileSync(join(dir, 'omni-turbo.lock.json'), JSON.stringify({
    'loras/omni-turbo-8': { files: [fast] },
    'loras/omni-turbo-4': { files: [faster] },
  }));
  writeFileSync(join(dir, 'rewriters.lock.json'), JSON.stringify({ [heretic]: { files: [rewrite] } }));
  const upscaler = 'upscalers/realesr-general-x4v3';
  const weights = item('realesr-general-x4v3.pth', 'test upscaler');
  writeFileSync(join(dir, 'upscaler.lock.json'), JSON.stringify({
    [upscaler]: { revision: 'test', files: [weights] },
  }));
  const encoder = item('processor/test.json', 'BF16 shared');
  const baseNet = item('transformer.safetensors', 'BF16 base');
  const fastNet = item('transformer.safetensors', 'BF16 turbo');
  const compact = item('base.gguf', 'Q8 base'), quick = item('turbo.gguf', 'Q8 turbo');
  writeFileSync(join(dir, 'pytorch-q8.lock.json'), JSON.stringify({
    'diffusers/q8/base': { files: [compact] },
    'diffusers/q8/turbo': { files: [quick] },
  }));
  writeFileSync(join(dir, 'diffusers.lock.json'), JSON.stringify({
    'diffusers/qwen21': { files: [encoder, vae, bftext] },
    'diffusers/qwen21/transformer': { files: [baseNet] },
    'diffusers/turbo': { files: [fastNet] },
  }));
  const catalog = loadCatalog(dir);
  const local = (group: string, path: string) => join(dir, 'models', group, path);
  mkdirSync(local('turbo-q8', 'encoder'), { recursive: true });
  writeFileSync(local('turbo-q8', shared.path + '.part'), 'sha');
  await run();
  assert.deepEqual(ranges, [3]);
  assert.equal(requests.length, 9);
  assert.equal(catalog.text('q8'), null);
  assert.match(catalog.text('bf16')!, /models:text:bf16/);
  assert.equal(existsSync(local('turbo-q8', duplicate.path)), false);
  assert.equal(existsSync(local('base-q8', duplicate.path)), false);
  assert.equal(existsSync(local('turbo-q8', qtext.path)), false);
  assert.equal(existsSync(local('diffusers/qwen21', vae.path)), true);
  assert.equal(catalog.upscaler(), null);
  assert.equal(catalog.upscalerSpec.sha256, weights.sha256);
  rmSync(local(upscaler, weights.path));
  assert.match(catalog.upscaler()!, /--upscaler/);
  assert.equal(catalog.image('omni-turbo-8'), null);
  await run('--upscaler');
  await run('--upscaler', '--verify');
  assert.equal(catalog.upscaler(), null);
  assert.equal(readFileSync(local('base-q8', shared.path), 'utf8'), 'shared data');
  assert.equal(catalog.image('turbo'), null);
  assert.equal(catalog.image('omni'), null);
  assert.match(catalog.enhancer('heretic')!, /models:rewriters/);
  assert.equal(catalog.enhancer('builtin'), null);
  await run('--rewriters');
  assert.equal(catalog.enhancer('heretic'), null);
  await run('--verify');
  await run('--rewriters', '--verify');
  assert.equal(requests.length, 11);
  assert.equal(catalog.image('omni-turbo-8'), null);
  rmSync(local('loras/omni-turbo-8', fast.path));
  assert.match(catalog.image('omni-turbo-8')!, /omni-turbo-8/);
  assert.equal(catalog.image('omni-turbo-4'), null);
  assert.equal(catalog.image('omni'), null);
  await run('--omni-turbo');
  assert.equal(catalog.image('omni-turbo-8'), null);

  rmSync(local(omni, adapter.path));
  assert.match(catalog.image('omni-turbo-4')!, /omni-v0.1/);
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
  assert.equal(requests.length, 14);
  assert.match(catalog.image('turbo', 'pytorch')!, /models:pytorch/);
  rmSync(local('base-q8', shared.path));
  rmSync(local(heretic, rewrite.path));
  await run('--pytorch');
  await run('--pytorch', '--verify');
  assert.equal(catalog.image('omni', 'pytorch'), null);
  assert.equal(catalog.image('turbo', 'pytorch'), null);
  assert.equal(requests.length, 18);
  await run('--pytorch-q8');
  await run('--pytorch-q8', '--verify');
  assert.equal(catalog.enhancer('heretic'), null);
  assert.equal(requests.length, 18);
  await run('--text-bf16');
  assert.equal(catalog.text('bf16'), null);
  assert.equal(catalog.image('turbo', 'pytorch'), null);
  rmSync(local('base-q8', qtext.path));
  assert.match(catalog.text('q8')!, /models:text:q8/);
  assert.equal(catalog.text('bf16'), null);
  await run('--pytorch');
  assert.equal(catalog.text('q8'), null);
  assert.equal(catalog.text('bf16'), null);
  rmSync(local('diffusers/qwen21', vae.path));
  assert.match(catalog.image('turbo', 'mlx')!, /diffusers/);
  assert.match(catalog.image('turbo', 'pytorch')!, /diffusers/);
  await run('--pytorch');
  assert.equal(existsSync(local('turbo-q8', duplicate.path)), false);
  assert.equal(existsSync(local('diffusers/turbo', fastNet.path)), false);
  assert.equal(existsSync(local('diffusers/qwen21/transformer', baseNet.path)), false);
  assert.match(catalog.image('base', 'mlx')!, /base-q8/);
  assert.equal(catalog.image('base', 'pytorch'), null);
  assert.equal(catalog.image('omni-turbo-4', 'pytorch'), null);
  rmSync(local('diffusers/q8/turbo', quick.path));
  assert.match(catalog.image('turbo', 'pytorch')!, /models:pytorch/);
  assert.equal(catalog.image('turbo', 'mlx'), null);
  assert.equal(catalog.image('omni-turbo-8', 'pytorch'), null);
  rmSync(local('diffusers/q8/base', compact.path));
  for (const p of ['omni', 'omni-turbo-4', 'omni-turbo-8', 'base'] as const)
    assert.match(catalog.image(p, 'pytorch')!, /models:pytorch/);
});

test('selected Conda interpreter is scoped to this project and OS', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'atelier '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.runtime'));
  const python = join(dir, 'image-editor', 'python.exe');
  writeFileSync(runtimeFile(dir, 'win32'), JSON.stringify({ python, engine: true }));
  assert.equal(pythonPath(dir, 'win32'), python);
  assert.equal(pythonPath(dir, 'linux'), join(dir, '.venv', 'bin', 'python'));
  const alternate = torchPython(dir, 'win32');
  mkdirSync(join(alternate, '..'), { recursive: true });
  writeFileSync(alternate, '');
  assert.equal(appPython(dir, 'win32'), alternate);
  mkdirSync(join(python, '..'), { recursive: true });
  writeFileSync(python, '');
  assert.equal(appPython(dir, 'win32'), python);
});
