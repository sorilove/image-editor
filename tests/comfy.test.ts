import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { translateWorkflow } from '../server/comfy-workflow.js';

const temp = mkdtempSync(join(tmpdir(), 'atelier-comfy-'));
process.env.ATELIER_DEV = '1';
process.env.ATELIER_DEV_DATA = temp;
const { Store, root } = await import('../server/store.js');
const { Queue } = await import('../server/queue.js');
const { application } = await import('../server/http.js');
const { comfyServer } = await import('../server/comfy.js');
const { runtimeErrors } = await import('../server/policy.js');
const db = new Store(),
  reader = new Store({ readOnly: true });
const queue = new Queue(db, join(root, 'tests/fixture.py'));
const api = application(db, queue);
const key = db.issue('gallery');
const other = db.issue('other');
const index = join(temp, 'comfy.sqlite');
let bridge: ReturnType<typeof comfyServer>, base: string;
async function listen() {
  bridge = comfyServer(reader, (api.address() as AddressInfo).port, index);
  bridge.listen(0, '127.0.0.1');
  await once(bridge, 'listening');
  base = 'http://127.0.0.1:' + (bridge.address() as AddressInfo).port;
}
before(async () => {
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  queue.start();
  await listen();
});
after(async () => {
  await new Promise<void>((resolve) => bridge.close(() => resolve()));
  api.close();
  api.closeAllConnections();
  await queue.shutdown();
  reader.db.close();
  db.db.close();
  rmSync(temp, { recursive: true, force: true });
});
const call = (url: string, init: RequestInit = {}, token = key.token) =>
  fetch(base + url, { ...init, headers: { Authorization: 'Bearer ' + token, ...init.headers } });
const post = (url: string, data: unknown, token = key.token) =>
  call(
    url,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) },
    token,
  );
const node = (class_type: string, inputs: Record<string, unknown>) => ({ class_type, inputs });
const sampler = {
  seed: 90000000000000,
  steps: 25,
  cfg: 1,
  sampler_name: 'euler',
  scheduler: 'simple',
  denoise: 1,
};
function generate(count = 1, text = 'a small pond') {
  return {
    m: node('CheckpointLoaderSimple', { ckpt_name: 'atelier/base' }),
    txt: node('CLIPTextEncode', { clip: ['m', 1], text }),
    canvas: node('EmptyLatentImage', { width: 512, height: 512, batch_size: count }),
    sample: node('KSampler', {
      ...sampler,
      model: ['m', 0],
      positive: ['txt', 0],
      negative: ['txt', 0],
      latent_image: ['canvas', 0],
    }),
    decode: node('VAEDecode', { samples: ['sample', 0], vae: ['m', 2] }),
    save: node('SaveImage', { images: ['decode', 0], filename_prefix: '../never-used' }),
  };
}
async function upload() {
  const form = new FormData();
  const bytes = readFileSync(join(root, 'dashboard/examples/alpha.png'));
  form.append('image', new Blob([bytes], { type: 'image/png' }), 'reference.png');
  form.append('subfolder', 'pose_studio');
  form.append('overwrite', 'true');
  const res = await call('/upload/image', { method: 'POST', body: form });
  assert.equal(res.status, 200);
  const image = await res.json();
  assert.match(image.name, /^asset_[a-f0-9]{32}\.png$/);
  assert.equal(image.subfolder, '');
  return image.name as string;
}
function edit(pose: string, portrait: string) {
  return {
    '1': node('LoadImage', { image: portrait }),
    '2': node('LoadImage', { image: pose }),
    '4': node('UNETLoader', { unet_name: 'image2image/qwen_image_2.1_bf16.safetensors' }),
    '5': node('LoraLoaderModelOnly', {
      model: ['4', 0],
      lora_name: 'qwen2.1/动作编辑VNCCS_QI2_PoseStudioV2_3294845.safetensors',
      strength_model: 1,
    }),
    '6': node('QwenImage21Cache', { model: ['5', 0] }),
    '7': node('CLIPLoader', { clip_name: 'text_encoders/qwen3vl_8b_bf16.safetensors', type: 'qwen_image' }),
    '8': node('VAELoader', { vae_name: 'vae/qwen_image_2.1_vae_bf16.safetensors' }),
    '9': node('TextEncodeQwenImage21', {
      clip: ['7', 0],
      vae: ['8', 0],
      prompt: 'a blue bird',
      resolution: 512,
      'images.image_1': ['2', 0],
      'images.image_2': ['1', 0],
    }),
    '10': node('KSampler', {
      ...sampler,
      model: ['6', 0],
      positive: ['9', 0],
      negative: ['9', 1],
      latent_image: ['9', 2],
    }),
    '11': node('VAEDecode', { samples: ['10', 0], vae: ['8', 0] }),
    '12': node('SaveImage', { images: ['11', 0] }),
  };
}
async function finished(id: string) {
  for (let i = 0; i < 100; i++) {
    const history = await (await call('/history/' + id)).json();
    if (history[id]) return history[id];
    await delay(100);
  }
  throw Error('Missing prompt history');
}
test('local gallery preflight, authentication and safe input filenames', async () => {
  assert.equal((await fetch(base + '/system_stats')).status, 401);
  assert.equal((await call('/system_stats', { headers: { origin: 'https://example.org' } })).status, 403);
  const stats = await call('/api/system_stats', { headers: { origin: 'http://localhost:5173' } });
  assert.equal(stats.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  assert.equal((await stats.json()).atelier.simulated, true);
  const info = await (await call('/object_info')).json();
  assert.ok(
    info.UNETLoader.input.required.unet_name[0].includes('qwen_image_edit_2509_fp8_e4m3fn.safetensors'),
  );
  assert.deepEqual(Object.keys(await (await call('/object_info/KSampler')).json()), ['KSampler']);
  assert.deepEqual(await (await call('/object_info/Unknown')).json(), {});
  assert.equal((await call('/view?filename=..%2Fjobs.sqlite')).status, 404);
  const tmp = db.issue('revoked');
  db.revoke(tmp.id);
  assert.equal((await call('/queue', {}, tmp.token)).status, 401);
});
test('two gallery uploads, WebSocket progress, result and history after a bridge restart', async () => {
  const pose = await upload(),
    portrait = await upload();
  assert.notEqual(pose, portrait);
  const uploaded = await call('/view?type=input&filename=' + pose);
  assert.equal(uploaded.status, 200);
  await uploaded.arrayBuffer();
  assert.equal((await call('/view?type=output&filename=' + pose)).status, 404);
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/ws?clientId=pose_studio_test', [
    'comfyui',
    'comfyui-auth.' + key.token,
  ]);
  const events: { type: string; data: Record<string, unknown> }[] = [];
  socket.on('message', (data) => events.push(JSON.parse(data.toString())));
  await once(socket, 'open');
  const id = 'test_two_ref';
  try {
    const res = await post('/prompt', {
      prompt_id: id,
      client_id: 'pose_studio_test',
      prompt: edit(pose, portrait),
    });
    assert.equal(res.status, 200);
    const accepted = await res.json();
    assert.equal(accepted.prompt_id, id);
    assert.equal(accepted.atelier.engine_id, 'preview');
    assert.equal(accepted.atelier.profile, 'base');
    assert.equal(accepted.atelier.steps, 35);
    assert.equal(accepted.atelier.seed, sampler.seed % 2147483648);
    assert.deepEqual(db.list()[0].request.references, [pose.slice(0, -4), portrait.slice(0, -4)]);
    assert.equal((await post('/prompt', { prompt_id: id, prompt: generate() })).status, 409);
    const item = await finished(id);
    assert.equal(item.status.completed, true);
    const output = item.outputs['12'].images[0];
    const png = await call('/view?' + new URLSearchParams(output));
    assert.equal(png.headers.get('content-type'), 'image/png');
    assert.equal(
      Buffer.from(await png.arrayBuffer())
        .subarray(1, 4)
        .toString(),
      'PNG',
    );
    assert.equal((await call('/view?filename=' + output.filename + '&subfolder=../')).status, 404);
    assert.deepEqual(await (await call('/history/' + id, {}, other.token)).json(), {});
    for (let i = 0; i < 40 && !events.some((e) => e.type === 'execution_success'); i++) await delay(25);
    const matching = events.filter((e) => e.data.prompt_id === id);
    assert.ok(matching.some((e) => e.type === 'progress' && e.data.stage === 'detail'));
    assert.deepEqual(
      matching.filter((e) => e.type === 'executing').map((e) => e.data.node),
      ['10', '11', '12', null],
    );
    assert.ok(matching.some((e) => e.type === 'execution_success'));
  } finally {
    socket.close();
    await once(socket, 'close');
  }
  await new Promise<void>((resolve) => bridge.close(() => resolve()));
  assert.ok(!readFileSync(index).includes(key.token));
  await listen();
  assert.equal((await (await call('/history/' + id)).json())[id].status.completed, true);
});
test('gallery composition opts in explicitly and does not reinterpret numbered prompts',()=>{
  const graph=edit('pose','portrait');
  const find=(id:string)=>({id,kind:'inputs' as const,width:512,height:512,bytes:100});
  assert.equal(translateWorkflow(graph,find).request.composition,undefined);
  Object.assign(graph['9'].inputs,{atelier_composition:'staged'});
  const req=translateWorkflow(graph,find).request;
  assert.deepEqual(req.references,['portrait','pose']);
  assert.equal(req.composition?.target,'portrait');
  assert.deepEqual(req.composition?.elements,[{source:'pose',role:'pose',method:'blend'}]);
  Object.assign(graph['9'].inputs,{prompt:'Use the person from image 2'});
  assert.throws(()=>translateWorkflow(graph,find),/사진 번호/);
});
test('Edit 2509 maps references in slot order and uses the pose image aspect ratio', () => {
  const graph = {
    ...edit('pose', 'portrait'),
    '3': node('LoadImage', { image: 'costume' }),
    '4': node('UNETLoader', { unet_name: 'qwen_image_edit_2509_fp8_e4m3fn.safetensors' }),
    '5': node('LoraLoaderModelOnly', {
      model: ['4', 0],
      lora_name: 'Qwen-Image-Edit-2509-Lightning-4steps-V1.0-bf16.safetensors',
      strength_model: 1,
    }),
    '6': node('ModelSamplingAuraFlow', { model: ['5', 0], shift: 3 }),
    '9': node('TextEncodeQwenImageEditPlus', {
      clip: ['7', 0],
      prompt: 'birds',
      image1: ['1', 0],
      image2: ['3', 0],
      image3: ['2', 0],
    }),
    scale: node('ImageScaleToTotalPixels', { image: ['2', 0], megapixels: 1 }),
    latent: node('VAEEncode', { pixels: ['scale', 0], vae: ['8', 0] }),
    ref: node('ReferenceLatent', { conditioning: ['9', 0], latent: ['latent', 0] }),
    '10': node('KSampler', {
      ...sampler,
      model: ['6', 0],
      positive: ['ref', 0],
      negative: ['9', 0],
      latent_image: ['latent', 0],
    }),
  };
  const { request } = translateWorkflow(graph, (id) => ({
    id,
    kind: 'inputs',
    width: id === 'pose' ? 320 : 512,
    height: 512,
    bytes: 100,
  }));
  assert.equal(request.profile, 'turbo');
  assert.deepEqual(request.references, ['portrait', 'costume', 'pose']);
  Object.assign(graph['9'].inputs,{atelier_composition:'together',prompt:'Keep the same face'});
  const mapped=translateWorkflow(graph,id=>({id,kind:'inputs',width:512,height:512,bytes:100})).request;
  assert.deepEqual(mapped.composition?.elements.map(e=>e.role),['pose','outfit']);
  assert.ok(Number(request.width) < Number(request.height));
});
test('reject malformed graphs before submission and preserve independent adapter strengths', async () => {
  const graph = generate();
  graph.sample.inputs.negative = null;
  const bad = await post('/prompt', { prompt: graph });
  assert.equal(bad.status, 400);
  assert.ok((await bad.json()).node_errors.sample);
  assert.equal((await post('/prompt', { prompt: edit('../no.png', 'missing.png') })).status, 400);
  const cycle = { ...generate(), m: node('CFGNorm', { strength: 1, model: ['m', 0] }) };
  assert.equal((await post('/prompt', { prompt: cycle })).status, 400);
  const lora = 'lora_' + 'a'.repeat(32);
  const combo = {
    ...generate(),
    mine: node('LoraLoaderModelOnly', { model: ['m', 0], lora_name: lora, strength_model: 0.65 }),
    omni: node('LoraLoaderModelOnly', {
      model: ['mine', 0],
      lora_name: 'atelier/omni',
      strength_model: 0.25,
    }),
  };
  combo.sample.inputs.model = ['omni', 0];
  const { request } = translateWorkflow(combo, () => undefined);
  assert.deepEqual(
    [request.mode, request.lora_id, request.lora_scale, request.profile, request.omni_scale],
    ['generate', lora, 0.65, 'omni', 0.25],
  );
  for (const profile of ['omni-turbo-8', 'omni-turbo-4']) {
    combo.m.inputs.ckpt_name = 'atelier/' + profile;
    const { request } = translateWorkflow(combo, () => undefined);
    assert.equal(request.profile, profile);
    assert.equal(request.lora_id, lora);
    assert.equal(request.omni_scale, 0.25);
  }
});
test('reconnecting with the same client ID follows the active job without resubmitting', async () => {
  const client_id = 'pose_studio_reconnect';
  const connect = async () => {
    const socket = new WebSocket(base.replace('http:', 'ws:') + '/api/ws?clientId=' + client_id, {
      headers: { Authorization: 'Bearer ' + key.token },
    });
    const received: string[] = [];
    socket.on('message', (msg) => received.push(JSON.parse(msg.toString()).type));
    await once(socket, 'open');
    return { socket, received };
  };
  const initial = await connect();
  const accepted = await (await post('/prompt', { client_id, prompt: generate(2) })).json();
  await once(initial.socket, 'message', { signal: AbortSignal.timeout(3000) });
  initial.socket.close();
  await once(initial.socket, 'close');
  const replay = await connect();
  try {
    const history = await finished(accepted.prompt_id);
    assert.equal(history.outputs.save.images.length, 2);
    for (let i = 0; i < 40 && !replay.received.includes('execution_success'); i++) await delay(25);
    assert.ok(replay.received.includes('execution_success'));
  } finally {
    replay.socket.close();
    await once(replay.socket, 'close');
  }
});
test('queue cancellation and interrupts are scoped to the submitting token', async () => {
  const first = await (await post('/prompt', { prompt: generate(4, 'simulate pending interrupt') })).json();
  const next = await (await post('/prompt', { prompt: generate() })).json();
  const tasks = await (await call('/queue')).json();
  assert.equal(tasks.queue_running[0][1], first.prompt_id);
  assert.equal(tasks.queue_pending[0][1], next.prompt_id);
  await post('/queue', { clear: true }, other.token);
  await post('/interrupt', {}, other.token);
  assert.equal((await (await call('/prompt')).json()).exec_info.queue_remaining, 2);
  await post('/queue', { delete: [next.prompt_id] });
  await post('/interrupt', { prompt_id: first.prompt_id });
  for (const id of [next.prompt_id, first.prompt_id]) {
    const item = await finished(id);
    assert.equal(item.status.messages[0][0], 'execution_interrupted');
  }
  const final = await (await post('/api/prompt', { prompt: generate() })).json();
  assert.equal((await finished(final.prompt_id)).outputs.save.images.length, 1);
});
test('WebSocket reports cancellation and worker failure only to the authenticated submitter', async () => {
  const client_id = 'pose_studio_events';
  const url = base.replace('http:', 'ws:') + '/ws?clientId=' + client_id;
  await assert.rejects(once(new WebSocket(url), 'open'), /401/);
  const connect = async (token: string) => {
    const socket = new WebSocket(url, ['comfyui', 'comfyui-auth.' + token]);
    const received: { type: string; data: { prompt_id?: string; exception_message?: string } }[] = [];
    socket.on('message', (data) => received.push(JSON.parse(data.toString())));
    await once(socket, 'open');
    return { socket, received };
  };
  const owner = await connect(key.token);
  const unrelated = await connect(other.token);
  try {
    const running = await (await post('/prompt', { client_id, prompt: generate(4, 'simulate pending interrupt') })).json();
    const waiting = await (await post('/prompt', { client_id, prompt: generate() })).json();
    // Inject a model error only after the second prompt has been accepted.
    runtimeErrors.base = 'fixture unavailable';
    await post('/interrupt', { prompt_id: running.prompt_id });
    assert.equal((await finished(waiting.prompt_id)).status.status_str, 'error');
    for (let i = 0; i < 60 && !owner.received.some((e) => e.type === 'execution_error'); i++) await delay(25);
    assert.ok(
      owner.received.some(
        (e) => e.type === 'execution_interrupted' && e.data.prompt_id === running.prompt_id,
      ),
    );
    assert.ok(
      owner.received.some(
        (e) =>
          e.type === 'execution_error' &&
          e.data.prompt_id === waiting.prompt_id &&
          e.data.exception_message === 'fixture unavailable',
      ),
    );
    assert.ok(unrelated.received.length && unrelated.received.every((e) => e.type === 'status'));
  } finally {
    delete runtimeErrors.base;
    for (const { socket } of [owner, unrelated]) socket.terminate();
  }
});
