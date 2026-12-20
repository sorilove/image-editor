import type { Asset, Profile } from './store.js';

// The gallery validates model names against object_info before it uploads.
// Names from its presets identify a mapping, never a path to open.
const edit2509 = 'qwen_image_edit_2509_fp8_e4m3fn.safetensors';
const qwen21 = 'image2image/qwen_image_2.1_bf16.safetensors';
const lightning = 'Qwen-Image-Edit-2509-Lightning-4steps-V1.0-bf16.safetensors';
const pose = 'qwen2.1/动作编辑VNCCS_QI2_PoseStudioV2_3294845.safetensors';
const models: Record<string, Profile> = {
  [edit2509]: 'turbo',
  [qwen21]: 'base',
  'atelier/turbo': 'turbo',
  'atelier/base': 'base',
  'atelier/omni': 'omni',
  'atelier/omni-turbo-8': 'omni-turbo-8',
  'atelier/omni-turbo-4': 'omni-turbo-4',
};
const clipNames = ['qwen_2.5_vl_7b_fp8_scaled.safetensors', 'text_encoders/qwen3vl_8b_bf16.safetensors'];
const vaeNames = ['qwen_image_vae.safetensors', 'vae/qwen_image_2.1_vae_bf16.safetensors'];
const size = ['INT', { default: 1024, min: 256, max: 2048, step: 32 }];
const text = ['STRING', { multiline: true }];
const image = ['IMAGE'];
const model = ['MODEL'];
const clip = ['CLIP'];
const vae = ['VAE'];
const conditioning = ['CONDITIONING'];
const latent = ['LATENT'];
const scale = ['FLOAT', { min: 0, max: 1, step: 0.05, default: 1 }];
const slotNames = Array.from({ length: 10 }, (_, i) => 'images.image_' + (i + 1));
const slots = Object.fromEntries(slotNames.map((key) => [key, image]));
const compositionMode = [['off', 'staged', 'together'], {default:'off'}];

function nodes(loras: string[]) {
  const def = (required: object, output: string[], optional: object = {}) => ({
    input: { required, optional },
    output,
  });
  return {
    LoadImage: def({ image: [[], { image_upload: true }] }, ['IMAGE', 'MASK']),
    UNETLoader: def({ unet_name: [Object.keys(models)] }, model, { weight_dtype: ['STRING'] }),
    CheckpointLoaderSimple: def({ ckpt_name: [Object.keys(models)] }, ['MODEL', 'CLIP', 'VAE']),
    LoraLoaderModelOnly: def(
      { model, lora_name: [[lightning, pose, 'atelier/omni', ...loras]], strength_model: scale },
      model,
    ),
    ModelSamplingAuraFlow: def({ model, shift: ['FLOAT'] }, model),
    CFGNorm: def({ model, strength: ['FLOAT'] }, model),
    QwenImage21Cache: def({ model }, model, { device: ['STRING'], dtype: ['STRING'] }),
    CLIPLoader: def({ clip_name: [clipNames], type: ['STRING'] }, clip, { device: ['STRING'] }),
    VAELoader: def({ vae_name: [vaeNames] }, vae),
    CLIPTextEncode: def({ clip, text }, conditioning),
    TextEncodeQwenImage21: def(
      { clip, vae, prompt: text, resolution: size },
      ['CONDITIONING', 'CONDITIONING', 'LATENT'],
      { negative_prompt: text, ...slots, atelier_composition: compositionMode },
    ),
    TextEncodeQwenImageEditPlus: def({ clip, prompt: text }, conditioning, {
      image1: image,
      image2: image,
      image3: image,
      atelier_composition: compositionMode,
      vae,
    }),
    ImageScaleToTotalPixels: def(
      { image, megapixels: ['FLOAT', { min: 0.06, max: 4, step: 0.1, default: 1 }] },
      image,
      { upscale_method: ['STRING'], resolution_steps: ['INT'] },
    ),
    VAEEncode: def({ pixels: image, vae }, latent),
    ReferenceLatent: def({ conditioning, latent }, conditioning),
    EmptyLatentImage: def({ width: size, height: size, batch_size: ['INT', { min: 1, max: 4 }] }, latent),
    KSampler: def(
      {
        model,
        positive: conditioning,
        negative: conditioning,
        latent_image: latent,
        seed: ['INT', { min: 0, max: Number.MAX_SAFE_INTEGER }],
        steps: ['INT'],
        cfg: ['FLOAT'],
        sampler_name: ['STRING'],
        scheduler: ['STRING'],
        denoise: ['FLOAT', { min: 0.15, max: 1, step: 0.05 }],
      },
      latent,
    ),
    VAEDecode: def({ samples: latent, vae }, image),
    SaveImage: def({ images: image }, [], { filename_prefix: ['STRING'] }),
    PreviewImage: def({ images: image }, []),
  };
}

export function objectInfo(loras: string[] = []) {
  return Object.fromEntries(
    Object.entries(nodes(loras)).map(([name, node]) => [
      name,
      {
        ...node,
        name,
        display_name: name,
        category: 'Atelier',
        output_node: !node.output.length,
        output_name: node.output,
        output_is_list: node.output.map(() => false),
        description:
          'Atelier Qwen Image 2.1 호환 입력입니다. 프리셋의 모델명과 샘플러는 편집기 설정으로 변환됩니다.',
      },
    ]),
  );
}

export class WorkflowError extends Error {
  constructor(
    public node: string,
    message: string,
  ) {
    super(message);
  }
}
type Inputs = Record<string, unknown>;
type Node = { id: string; type: string; inputs: Inputs };
const bad = (id: string, message: string): never => {
  throw new WorkflowError(id, message);
};
const record = (v: unknown): v is Inputs => !!v && typeof v === 'object' && !Array.isArray(v);

function dimensions(asset: Asset, pixels: number) {
  const factor = Math.sqrt(pixels / (asset.width * asset.height));
  const side = (v: number) => Math.max(256, Math.min(2048, Math.round((v * factor) / 32) * 32));
  return { width: side(asset.width), height: side(asset.height) };
}

export function translateWorkflow(graph: unknown, findImage: (name: string) => Asset | undefined) {
  if (!record(graph) || Object.keys(graph).length > 100) return bad('', 'API 형식의 워크플로가 필요합니다.');
  const info = objectInfo();
  const all = new Map<string, Node>();
  for (const [id, node] of Object.entries(graph)) {
    if (
      !/^[\w:-]{1,80}$/.test(id) ||
      !record(node) ||
      typeof node.class_type !== 'string' ||
      !Object.hasOwn(info, node.class_type) ||
      !record(node.inputs)
    )
      return bad(id, '지원하지 않는 노드 또는 입력 형식입니다.');
    for (const key of Object.keys(info[node.class_type].input.required))
      if (!Object.hasOwn(node.inputs, key)) bad(id, key + ' 입력이 없습니다.');
    all.set(id, { id, type: node.class_type, inputs: node.inputs });
  }
  function link(node: Node, field: string, ...types: string[]) {
    const edge = node.inputs[field];
    if (
      !Array.isArray(edge) ||
      edge.length !== 2 ||
      typeof edge[0] !== 'string' ||
      !Number.isInteger(edge[1])
    )
      return bad(node.id, field + ' 연결을 확인하세요.');
    const source = all.get(edge[0]);
    if (!source || (types.length && !types.includes(source.type)) || !info[source.type].output[edge[1]])
      return bad(node.id, field + ' 노드 종류 또는 출력 번호를 확인하세요.');
    return source;
  }
  // Validate wires before following them. Only the supported graph is read.
  const checked = new Set<Node>(),
    visiting = new Set<Node>();
  function check(node: Node) {
    if (checked.has(node)) return;
    if (visiting.has(node)) bad(node.id, '노드에 순환 연결이 있습니다.');
    visiting.add(node);
    const spec = info[node.type].input;
    const fields: Inputs = { ...spec.required, ...spec.optional };
    for (const [name, value] of Object.entries(node.inputs)) {
      const expected = fields[name];
      if (!Array.isArray(value)) {
        if (Array.isArray(expected)) {
          const kind = expected[0];
          if (['MODEL', 'VAE', 'CLIP', 'IMAGE', 'LATENT', 'CONDITIONING'].includes(kind))
            bad(node.id, name + ' 노드를 연결하세요.');
          if (kind === 'STRING' && typeof value !== 'string') bad(node.id, name + ' 문자열을 확인하세요.');
          if (
            (kind === 'INT' && !Number.isSafeInteger(value)) ||
            (kind === 'FLOAT' && !Number.isFinite(value))
          )
            bad(node.id, name + ' 숫자를 확인하세요.');
          if (['clip_name', 'vae_name'].includes(name) && !kind.includes(value))
            bad(node.id, name + ' 모델을 지원하지 않습니다.');
        }
        continue;
      }
      const from = link(node, name);
      if (!Array.isArray(expected) || expected[0] !== info[from.type].output[value[1]])
        bad(node.id, name + ' 연결 형식이 다릅니다.');
      check(from);
    }
    visiting.delete(node);
    checked.add(node);
  }
  const sinks = [...all.values()].filter((n) => ['SaveImage', 'PreviewImage'].includes(n.type));
  if (sinks.length !== 1) return bad('', 'SaveImage 또는 PreviewImage 출력 하나가 필요합니다.');
  const output = sinks[0];
  check(output);
  const decoder = link(output, 'images', 'VAEDecode');
  const sampler = link(decoder, 'samples', 'KSampler');
  if ([...checked].filter((n) => n.type === 'KSampler').length !== 1)
    bad(sampler.id, '한 번에 KSampler 하나만 사용할 수 있습니다.');
  let positive = link(sampler, 'positive');
  while (positive.type === 'ReferenceLatent') positive = link(positive, 'conditioning');
  const prompt = positive.inputs.prompt ?? positive.inputs.text;
  if (typeof prompt !== 'string' || !prompt.trim()) return bad(positive.id, '긍정 프롬프트를 입력하세요.');
  let source = link(sampler, 'model');
  let personal: string | undefined, strength: number | undefined, omni: number | undefined;
  while (!['UNETLoader', 'CheckpointLoaderSimple'].includes(source.type)) {
    if (source.type === 'LoraLoaderModelOnly') {
      const { lora_name: name, strength_model: power } = source.inputs;
      if (typeof power !== 'number' || power < 0 || power > 1)
        return bad(source.id, 'LoRA 강도는 0~1입니다.');
      if (name === 'atelier/omni') {
        if (omni !== undefined) bad(source.id, 'Omni는 한 번만 연결하세요.');
        omni = power;
      } else if (typeof name === 'string' && /^lora_[a-f0-9]{32}$/.test(name)) {
        if (personal) bad(source.id, '개인 LoRA는 하나만 지원합니다.');
        if (power) {
          personal = name;
          strength = power;
        }
      } else if (name !== lightning && name !== pose) bad(source.id, '등록된 LoRA만 사용할 수 있습니다.');
    }
    source = link(source, 'model');
  }
  const name = source.inputs.unet_name ?? source.inputs.ckpt_name;
  if (typeof name !== 'string' || !Object.hasOwn(models, name))
    return bad(source.id, '지원하지 않는 모델입니다.');
  const selected = models[name];
  const profile = selected.startsWith('omni')
    ? omni === 0 ? 'base' : selected
    : omni ? 'omni' : selected;
  const load = (node: Node) => {
    const filename = node.inputs.image;
    const asset = typeof filename === 'string' && findImage(filename);
    return asset || bad(node.id, '참조 이미지를 다시 업로드하세요.');
  };
  const keys = positive.type === 'TextEncodeQwenImage21' ? slotNames : ['image1', 'image2', 'image3'];
  const refs = keys
    .filter((key) => key in positive.inputs)
    .map((key) => load(link(positive, key, 'LoadImage')));
  const canvas = link(sampler, 'latent_image', 'EmptyLatentImage', 'VAEEncode', 'TextEncodeQwenImage21');
  let width: unknown,
    height: unknown,
    count = 1;
  if (canvas.type === 'EmptyLatentImage') {
    ({ width, height } = canvas.inputs);
    count = Number(canvas.inputs.batch_size);
  } else if (canvas.type === 'VAEEncode') {
    const input = link(canvas, 'pixels', 'ImageScaleToTotalPixels', 'LoadImage');
    const original = load(input.type === 'LoadImage' ? input : link(input, 'image', 'LoadImage'));
    if (!refs.length) refs.push(original);
    const mp = input.inputs.megapixels ?? (original.width * original.height) / 1024 ** 2;
    if (typeof mp !== 'number' || !(mp > 0 && mp <= 16)) return bad(input.id, '출력 화소 수를 확인하세요.');
    ({ width, height } = dimensions(original, mp * 1024 ** 2));
  } else {
    const resolution = canvas.inputs.resolution;
    if (!refs.length || typeof resolution !== 'number' || resolution < 256 || resolution > 2048)
      return bad(canvas.id, '참조 이미지와 출력 해상도를 확인하세요.');
    // The gallery's 2.1 two-image preset places the pose first, the three-image preset last.
    ({ width, height } = dimensions(refs.length === 2 ? refs[0] : refs.at(-1)!, resolution ** 2));
  }
  // Preserve the gallery's native slot order unless the caller opts into roles.
  const mode = positive.inputs.atelier_composition;
  let composition;
  if (mode !== undefined && mode !== 'off') {
    if ((mode !== 'staged' && mode !== 'together') || ![2,3].includes(refs.length) ||
        !keys.slice(0,refs.length).every(k=>k in positive.inputs))
      return bad(positive.id,'참조 합성에는 갤러리의 사진 2장 또는 3장 프리셋이 필요합니다.');
    if (/(?:image|photo|picture|img|이미지|사진|图像?|그림)\s*[_#-]?\s*\d|\d+\s*번|(?:첫|두|세)\s*번째|(?:first|second|third)\s+(?:image|photo|picture)|第[一二三123]张/i.test(prompt))
      return bad(positive.id,'합성 단계마다 사진 번호가 바뀝니다. 사진 번호를 빼고 원하는 결과를 적어 주세요.');
    if(positive.type==='TextEncodeQwenImage21' && refs.length===2)refs.reverse();
    const [person,other,last] = refs;
    composition={version:1,mode,target:person.id,elements:[
      {source:(last??other).id,role:'pose',method:'blend'},
      ...(last?[{source:other.id,role:'outfit',method:'blend'}]:[]),
    ]};
  }
  const seed = sampler.inputs.seed;
  if (
    typeof seed !== 'number' ||
    !Number.isSafeInteger(seed) ||
    seed < 0 ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > 4
  )
    return bad(sampler.id, '시드와 생성 장수를 확인하세요.');
  return {
    sampler: sampler.id,
    decoder: decoder.id,
    output: output.id,
    request: {
      mode: refs.length ? 'edit' : 'generate',
      profile,
      prompt,
      width,
      height,
      count,
      references: refs.map((a) => a.id),
      ...(composition ? {composition} : {}),
      seed: seed % (2147483649 - count),
      strength: refs.length ? sampler.inputs.denoise : 1,
      ...(personal ? { lora_id: personal, lora_scale: strength } : {}),
      ...(omni ? { omni_scale: omni } : {}),
    },
  };
}
