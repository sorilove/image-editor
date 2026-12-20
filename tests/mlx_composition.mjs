// Explicit GPU integration check. Uses a fresh database, harmless synthetic data
// and a generated rank-one adapter. Never opens the user's collection.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';

const base = resolve('output');
mkdirSync(base, { recursive: true });
const preview = process.argv.includes('--preview');
const folder = mkdtempSync(join(base, preview ? 'preview-composition-' : 'mlx-composition-'));
process.env.ATELIER_DATA = folder;
if (preview) {
  process.env.ATELIER_DEV = '1';
  process.env.ATELIER_DEV_DATA = folder;
} else delete process.env.ATELIER_DEV;
const { Store, pathOf, development, data } = await import('../dist/server/store.js');
const { application } = await import('../dist/server/http.js');
const { Queue, python } = await import('../dist/server/queue.js');
assert(development === preview && data === folder);
if (!preview)
  execFileSync(
    python,
    [
      '-c',
      'from filelock import FileLock; lease=FileLock("data/gpu.lock",timeout=0);lease.acquire();lease.release()',
    ],
    { windowsHide: true },
  );
const db = new Store(),
  queue = new Queue(db);
const server = application(db, queue);
const auth = { Authorization: 'Bearer ' + db.issue('MLX integration').token };
const profile = process.env.TEST_PROFILE || 'omni-turbo-4';
const saver = process.platform !== 'darwin';
const common = { engine: preview ? 'auto' : 'mlx', profile, gpu_memory_saver: saver, seed: 3681 };
const facts = [];
console.log(folder);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = 'http://127.0.0.1:' + server.address().port + '/v1/';
queue.start();

async function send(path, body, mime = 'application/json') {
  const result = await fetch(api + path, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': mime },
    body: mime === 'application/json' ? JSON.stringify(body) : body,
  });
  const json = await result.json();
  if (!result.ok) throw Error(JSON.stringify(json));
  return json;
}
function adapter() {
  const prefix = 'transformer.transformer_blocks.0.attn.to_q';
  const spec = JSON.stringify({
    [prefix + '.lora_A.weight']: { dtype: 'F32', shape: [1, 4096], data_offsets: [0, 16384] },
    [prefix + '.lora_B.weight']: { dtype: 'F32', shape: [4096, 1], data_offsets: [16384, 32768] },
  });
  const header = Buffer.from(spec.padEnd(Math.ceil(spec.length / 8) * 8));
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(header.length));
  const weights = Buffer.alloc(32768);
  for (let i = 0; i < weights.length; i += 4) weights.writeFloatLE((i % 8 === 0 ? 1 : -1) / 4096, i);
  return Buffer.concat([bytes, header, weights]);
}
async function run(title, settings) {
  const request = { ...common, ...settings };
  console.log('Start', title, new Date().toISOString());
  const current = await send('jobs', request);
  const events = await fetch(api + 'jobs/' + current.id + '/events', { headers: auth });
  assert(events.ok);
  await events.text();
  const job = db.get(current.id);
  console.log(title, job.state, job.error || '', new Date().toISOString());
  facts.push({ title, job });
  writeFileSync(join(folder, 'report.json'), JSON.stringify(facts, null, 2));
  if (job.state !== 'succeeded') throw Error(job.error || job.state);
  if (!preview) {
    assert.equal(job.metrics.applied_engine, 'mlx');
    assert.equal(!!job.metrics.gpu_memory_saver, saver);
  } else assert.equal(job.model.engine_id, 'preview');
  return job;
}
const generate = (code, ...args) =>
  execFileSync(python, ['-B', '-c', code, ...args], { cwd: folder, windowsHide: true });
async function objects() {
  generate(
    `
from PIL import Image,ImageDraw
from pathlib import Path
import sys
source=Path(sys.argv[1])
for name in ('spring','alpha','stage'):
    im=Image.open(source / (name+'.png')).convert('RGBA')
    im.thumbnail((448,448))
    im.save(name+'.png')
m=Image.new("L",Image.open("spring.png").size)
ImageDraw.Draw(m).rectangle((75,150,372,398),fill=255)
m.save("mask.png")
m=Image.new("L",m.size)
ImageDraw.Draw(m).rectangle((218,0,232,448),fill=255)
m.save("protect.png")
`,
    resolve('dashboard/examples'),
  );
  async function asset(name) {
    return (await send('assets', readFileSync(join(folder, name + '.png')), 'image/png')).id;
  }
  const [target, item, guitar, mask, protect] = await (async () => {
    const ids = [];
    for (const name of ['spring', 'alpha', 'stage', 'mask', 'protect']) ids.push(await asset(name));
    return ids;
  })();
  const test = await send(
    'loras/import?name=integration&trigger=compcheck',
    adapter(),
    'application/octet-stream',
  );
  const params = {
    mode: 'edit',
    edit_size: 'fast',
    restore_size: true,
    edit_method: 'lanczos',
    reference_size: 'auto',
    references: [target, item, guitar],
    prompt: 'Add a single mandarin in front of the shop and keep the window.',
    lora_id: test.id,
    lora_scale: 0.55,
  };
  const composition = {
    version: 1,
    target,
    protect,
    mode: 'staged',
    elements: [
      { source: item, role: 'item', method: 'blend', target_mask: mask, personal: true, scale: 0.35 },
      {
        source: guitar,
        role: 'item',
        method: 'paste',
        placement: { x: 0.29, y: 0.58, width: 0.24, angle: 8 },
        seam: true,
        personal: false,
      },
    ],
  };
  const first = await run('native and staged', { ...params, composition });
  assert.equal(first.stages.length, 2);
  assert.equal(first.stages[0].scale, 0.35);
  assert(first.stages[0].applied_prompt.includes('compcheck'));
  assert(!first.stages[1].applied_prompt.includes('compcheck'));
  assert(!first.stages[1].model.adapter);
  assert.equal(first.outputs[0].width, 448);
  assert.equal(first.stages[0].work_width, 512);
  assert.equal(first.stages[0].dimensions[0].width, 448);
  generate(
    `
from PIL import Image,ImageChops
import sys
orig=Image.open("spring.png").convert("RGBA")
output=Image.open(sys.argv[1]).convert("RGBA")
assert output.size==orig.size
diff=ImageChops.difference(output,orig)
assert diff.getbbox(alpha_only=False)
assert not diff.crop((218,0,233,448)).getbbox(alpha_only=False)
assert not diff.crop((0,0,448,80)).getbbox(alpha_only=False)
`,
    pathOf(first.outputs[0]),
  );
  const joints = [
    [0.5, 0.14],
    [0.52, 0.12],
    [0.48, 0.12],
    [0.55, 0.14],
    [0.45, 0.14],
    [0.61, 0.25],
    [0.39, 0.25],
    [0.68, 0.4],
    [0.31, 0.4],
    [0.64, 0.5],
    [0.35, 0.51],
    [0.58, 0.53],
    [0.42, 0.53],
    [0.6, 0.72],
    [0.4, 0.72],
    [0.62, 0.92],
    [0.38, 0.92],
  ].map((p) => [...p, 1]);
  const second = await run('fixed reference and multiple roles', {
    ...params,
    lora_id: undefined,
    lora_scale: undefined,
    strength: 0.95,
    edit_method: 'pad',
    reference_size: 512,
    prompt: 'Place a small standing orange-colored mascot on the street.',
    composition: {
      version: 1,
      mode: 'together',
      target,
      protect,
      elements: [
        { source: guitar, role: 'pose', method: 'blend', joints, target_mask: mask },
        { source: item, role: 'pattern', method: 'blend', target_mask: mask },
      ],
    },
  });
  assert.equal(second.stages[0].dimensions.length, 3);
  assert.equal(second.metrics.reference_size, 512);
  assert.equal(second.outputs[0].width, 448);
  const found = await run('locate', {
    mode: 'enhance',
    enhancer: 'builtin',
    locate: true,
    references: [item],
    prompt: 'orange fruit',
  });
  assert.equal(found.located.length, 4);
}
async function people() {
  assert(!preview, 'The pose comparison needs actual model output.');
  const { align } = await import('../dist/dashboard/pose.js');
  const width = 512,
    height = 672;
  async function sample(title, seed, prompt) {
    return (await run(title, { mode: 'generate', width, height, seed, prompt })).outputs[0];
  }
  const target = await sample(
    'subject',
    153,
    'Full length studio catalog photograph, one 38-year-old adult woman, dark bob haircut, plain white long-sleeve crewneck sweatshirt, straight navy jeans, black sneakers, standing centered facing the camera with both arms relaxed down by her sides, full figure from head to feet visible with generous margins, pale gray background.',
  );
  const guide = await sample(
    'pose guide',
    243,
    'Full length studio photograph of a 40 year old man in a blue long-sleeve shirt, brown trousers and shoes. He is standing with BOTH hands held high above his head, arms raised in a wide victory V shape, both open palms visible above his head, cheering. His entire body and hands are inside the frame. Plain pale background.',
  );
  const top = await sample(
    'clothing guide',
    382,
    'Clean product catalog photograph, a single vivid red varsity jacket with white sleeves and black buttons, front view buttoned up, laid flat, centered on a light grey background, no person, no text, no accessories.',
  );
  async function detect(pic) {
    const pose = await send('assets/' + pic.id + '/pose', {});
    console.log('People', pose.people.length);
    return pose.people[0];
  }
  const original = await detect(target),
    src = await detect(guide);
  assert(original && src, 'Human detection failed. Inspect the generated test subjects.');
  const joints = align(src, guide, target, original);
  const settings = {
    mode: 'edit',
    width,
    height,
    reference_size: 'auto',
    seed: 307,
    references: [target.id, guide.id],
    prompt:
      'Keep the first person, outfit, lighting and background. Change the body pose to match the second image.',
  };
  const plan = {
    version: 1,
    mode: 'staged',
    target: target.id,
    elements: [{ source: guide.id, role: 'pose', method: 'blend' }],
  };
  const raw = await run('direct pose reference', { ...settings, composition: plan });
  const pose = await run('joint guide', {
    ...settings,
    composition: { ...plan, elements: [{ ...plan.elements[0], joints }] },
  });
  function accuracy(pts) {
    if (!pts) return null;
    const shared = Array.from({ length: 12 }, (_, i) => i + 5).filter(
      (i) => joints[i][2] >= 0.3 && pts[i][2] >= 0.3,
    );
    const ys = joints
      .slice(0, 17)
      .filter((p) => p[2] >= 0.3)
      .map((p) => p[1] * height);
    const tolerance = (Math.max(...ys) - Math.min(...ys)) * 0.1;
    const within = shared.filter(
      (i) => Math.hypot((pts[i][0] - joints[i][0]) * width, (pts[i][1] - joints[i][1]) * height) <= tolerance,
    );
    return { visible: shared.length, within: within.length, tolerance, matching_joints: within };
  }
  const measures = {
    before: accuracy(original),
    photo: accuracy(await detect(raw.outputs[0])),
    skeleton: accuracy(await detect(pose.outputs[0])),
  };
  writeFileSync(join(folder, 'pose.json'), JSON.stringify(measures, null, 2));
  console.log(measures);
  await run('transfer top', {
    ...settings,
    references: [target.id, top.id],
    prompt:
      'Replace her white sweatshirt with the red varsity jacket from image 2. Keep her face, hair, jeans, shoes, pose and background unchanged.',
    composition: { ...plan, elements: [{ method: 'blend', source: top.id, role: 'top' }] },
  });
}
try {
  if (process.argv.includes('--people')) await people();
  else await objects();
  console.log(
    'Verified',
    facts.map((f) => [f.title, f.job.metrics.seconds, f.job.metrics.peak_bytes]),
  );
} finally {
  server.close();
  server.closeAllConnections();
  await queue.shutdown();
  db.db.close();
}
