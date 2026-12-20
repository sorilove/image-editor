import { lstatSync, readFileSync, statfsSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomInt } from 'node:crypto';
import { checkComposition, poseReady } from './composition.js';
import { appPython, backend, runtime } from '../scripts/platform.js';
import { diffusersRevision, engineIds, probe, selectEngine, torchMemoryMode } from './engines.js';
import {
  root,
  data,
  development,
  hash,
  referenceSizes,
  gpuMemoryModes,
  Store,
  pathOf,
  type Profile,
  type ImageEngine,
  textModels,
  type TextModel,
  type Params,
  type Enhancer,
  type EnhancerSpec,
} from './store.js';

export class Problem extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
export const fail = (message: string): never => {
  throw new Problem(400, 'invalid_request', message);
};
type Inventory = Record<
  string,
  { revision: string; repo: string; files: { path: string; size: number; sha256: string }[] }
>;
const heretic = 'rewriters/qwen3vl-heretic';
const upscaler = 'upscalers/realesr-general-x4v3';
const omniGroups = ['base-q8', 'loras/omni-v0.1', 'licenses/base'];
const groups = {
  turbo: ['turbo-q8', 'licenses/turbo'],
  'omni-turbo-8': omniGroups,
  'omni-turbo-4': omniGroups,
  omni: omniGroups,
  base: ['base-q8', 'licenses/base'],
};
export const isOmni = (profile: Profile) => profile.startsWith('omni');
const stepsByProfile: Record<Profile, number> = {
  turbo: 8, 'omni-turbo-8': 8, 'omni-turbo-4': 4, omni: 35, base: 35,
};
const accelerator = (profile: Profile) =>
  isOmni(profile) && profile !== 'omni' ? 'loras/' + profile : null;
export function loadCatalog(folder: string) {
  const models = join(folder, 'models');
  const inventory = readFileSync(join(folder, 'models.lock.json'));
  const rewrites = readFileSync(join(folder, 'rewriters.lock.json'));
  const accelerators = readFileSync(join(folder, 'omni-turbo.lock.json'));
  const sr = readFileSync(join(folder, 'upscaler.lock.json'));
  const srLock: Inventory = JSON.parse(sr.toString());
  const srHash = hash(sr);
  const turboLock: Inventory = JSON.parse(accelerators.toString());
  const torchFile = join(folder, 'diffusers.lock.json');
  const torchRaw = existsSync(torchFile) ? readFileSync(torchFile) : undefined;
  const torchLock: Inventory = torchRaw ? JSON.parse(torchRaw.toString()) : {};
  const torchHash = torchRaw ? hash(torchRaw) : '';
  const q8Raw = readFileSync(join(folder, 'pytorch-q8.lock.json'));
  const q8Lock: Inventory = JSON.parse(q8Raw.toString());
  const q8Hash = hash(q8Raw);
  const turboHash = hash(accelerators);
  const lock: Inventory = JSON.parse(inventory.toString());
  const rewriteLock: Inventory = JSON.parse(rewrites.toString());
  const modelHash = hash(inventory);
  const rewriteHash = hash(rewrites);
  return {
    lock,
    rewriteLock,
    turboLock,
    torchLock,
    q8Lock,
    upscaler: () => checkFiles([upscaler], models, srLock, srHash, 'models -- --upscaler'),
    upscalerSpec: {
      id: 'realesr-general-x4v3', revision: srLock[upscaler].revision,
      sha256: srLock[upscaler].files[0].sha256,
    },
    text(model: TextModel) {
      const q8 = model === 'q8';
      return checkFiles([q8 ? 'base-q8' : 'diffusers/qwen21'], models, q8 ? lock : torchLock,
        q8 ? modelHash : torchHash, q8 ? 'models:text:q8' : 'models:text:bf16',
        (_, path) => path.startsWith('text_encoder/'));
    },
    image(profile: Profile, engine: ImageEngine = 'mlx') {
      const extra = accelerator(profile);
      const torch = engine === 'pytorch';
      const common = checkFiles(['diffusers/qwen21'], models, torchLock, torchHash,
        torch ? 'models:pytorch' : 'models', (_, path) =>
          torch ? !path.startsWith('text_encoder/') : path.startsWith('vae/'));
      if (common) return common;
      if (torch) {
        const issue = checkFiles([q8Group(profile)], models, q8Lock, q8Hash, 'models:pytorch');
        if (issue) return issue;
      }
      return checkFiles(torch ? groups[profile].slice(1) : groups[profile], models, lock, modelHash,
        torch ? 'models:pytorch' : 'models', (group, path) => !group.endsWith('-q8') ||
          !/^(text_encoder|vae)\//.test(path) || path.endsWith('/config.json')) ||
        (extra && checkFiles([extra], models, turboLock, turboHash, 'models -- --omni-turbo'));
    },
    enhancer: (id?: Enhancer) =>
      id === 'heretic' ? checkFiles([heretic], models, rewriteLock, rewriteHash, 'models:rewriters') : null,
  };
}
const q8Group = (profile: Profile) => profile === 'turbo' ? 'diffusers/q8/turbo' : 'diffusers/q8/base';
const catalog = loadCatalog(root);
export const singleReference = !development && runtime(root)?.singleReference === 512 ? 512 : 1024;
const { lock, rewriteLock } = catalog;
export const profiles = Object.keys(groups) as Profile[];
export const runtimeErrors: Partial<Record<Profile, string>> = {};
export const engineErrors = { mlx: runtimeErrors, pytorch: {} as typeof runtimeErrors };
export const limits = {
  max_references: 10,
  max_bytes: 24 * 1024 * 1024,
  max_lora_bytes: 2 * 1024 ** 3,
  max_pixels: 16777216,
  max_count: 4,
  min_side: 256,
  max_side: 2048,
  alignment: 32,
  max_prompt: 4000,
};
export function defaultEnhancer(profile: Profile): Enhancer {
  return isOmni(profile) && process.env.ATELIER_OMNI_ENHANCER !== 'builtin' ? 'heretic' : 'builtin';
}

// Report lost literal text for review, without changing or filtering the prompt.
export function missingQuotes(original: string, rewritten: string) {
  const phrases = Array.from(original.matchAll(/"([^"\n]+)"|“([^”\n]+)”/g), (m) => m[1] ?? m[2]);
  return [...new Set(phrases.filter((s) => s.trim() && !rewritten.includes(s)))];
}

function textInfo(model: TextModel) {
  return model === 'q8' ? lock['base-q8'] : catalog.torchLock['diffusers/qwen21'];
}

export function enhancerSpec(_profile: Profile, id: Enhancer, textModel: TextModel = 'q8'): EnhancerSpec {
  const info = id === 'heretic' ? rewriteLock[heretic] : textInfo(textModel);
  return {
    id,
    repo: info.repo,
    revision: info.revision,
    sha256:
      id === 'heretic'
        ? info.files.find((entry) => entry.path.endsWith('.safetensors'))!.sha256
        : hash(JSON.stringify(info.files.filter((entry) => entry.path.startsWith('text_encoder/')))),
    layers: id === 'heretic' ? 59 : 0,
    scale: id === 'heretic' ? 1 : 0,
  };
}

export function manifest(profile: Profile, enhancer?: Enhancer, omniScale = 1,
  method?: Params['edit_method'], restore?: Params['restore_method'], engine: ImageEngine = 'mlx',
  textModel: TextModel = 'q8') {
  const [base, adapter] = groups[profile];
  const torch = engine === 'pytorch';
  const net = torch ? catalog.q8Lock[q8Group(profile)] : lock[base];
  const text = enhancerSpec(profile, 'builtin', textModel);
  const vae = catalog.torchLock['diffusers/qwen21'].files.find(f => f.path.startsWith('vae/') && f.path.endsWith('.safetensors'))!;
  const extra = accelerator(profile);
  const steps = stepsByProfile[profile];
  const file = (item: Inventory[string], scale: number) => ({
    repo: item.repo,
    revision: item.revision,
    scale,
    sha256: item.files.find((i) => i.path.endsWith('.safetensors'))!.sha256,
  });
  return {
    profile,
    repo: net.repo,
    revision: net.revision,
    engine_id: engine,
    bits: 8,
    compute_precision: torch ? 'bfloat16' : 'float16',
    ...(torch ? { pytorch_precision: 'q8' as const, shared_revision: catalog.torchLock['diffusers/qwen21'].revision,
      transformer_sha256: net.files.filter(f => f.path.endsWith('.gguf')).map(f => f.sha256) } : {}),
    text_model: textModel, text_revision: text.revision, text_sha256: text.sha256,
    vae_sha256: vae.sha256, vae_precision: 'float32' as const,
    ...(enhancer ? { enhancer: enhancerSpec(profile, enhancer, textModel) } : {}),
    ...((method === 'ai' || restore === 'ai') && !development ? { upscaler: catalog.upscalerSpec } : {}),
    engine: torch ? 'diffusers@' + diffusersRevision : 'mflux@6fd387f1b8a847936aabcad472698ebef708797f',
    steps,
    cfg: steps === 35 ? 5 : 1,
    negative_prompt: steps === 35 ? ' ' : null,
    adapter: isOmni(profile) ? file(lock[adapter], omniScale) : null,
    turbo_adapter: extra ? file(catalog.turboLock[extra], 1) : null,
    ...(extra ? { sigma_shift_terminal: null } : {}),
  };
}

function checkFiles(
  names: string[],
  models: string,
  manifest: Inventory,
  receiptHash: string,
  repair: string,
  include: (group: string, path: string) => boolean = () => true,
) {
  for (const group of names) {
    const base = join(models, group);
    try {
      const files = manifest[group].files.filter(entry => include(group, entry.path));
      if (!files.length) throw Error();
      const receipt = JSON.parse(readFileSync(join(base, '.verified.json'), 'utf8'));
      if (receipt.lock !== receiptHash) throw Error();
      for (const entry of files) {
        const st = lstatSync(join(base, entry.path), { bigint: true });
        if (
          !st.isFile() ||
          st.size !== BigInt(entry.size) ||
          String(st.mtimeNs) !== receipt.files[entry.path]
        )
          throw Error();
      }
    } catch {
      return group + ' 파일을 확인할 수 없습니다. npm run ' + repair + ' 명령으로 복구해 주세요.';
    }
  }
  return null;
}
export function reason(profile: Profile, engine: ImageEngine = 'mlx') {
  const failure = engineErrors[engine][profile];
  if (failure) return failure;
  if (!existsSync(appPython(root))) return 'npm run setup으로 Python 환경을 설치하세요.';
  if (development) return null;
  if (!backend()) return '이 환경에서는 npm run dev로 개발 모드를 실행하세요.';
  const device = probe(engine);
  if (device.reason) return device.reason;
  if (engine === 'pytorch' && !device.q8)
    return 'Q8 실행 검사에 실패했습니다. npm run setup:pytorch로 설치하세요.';
  return catalog.image(profile, engine);
}
export function resolveEngine(request: Pick<Params, 'profile' | 'engine' | 'mode' | 'prompt_mode'>) {
  if (development) return { id: 'mlx' as const, reason: reason(request.profile) };
  return selectEngine(request.engine ?? 'auto', backend(), id => reason(request.profile, id));
}
export function textReason(model: TextModel = 'q8') {
  return development ? null : catalog.text(model);
}
export function enhancerReason(id?: Enhancer) {
  return development ? null : catalog.enhancer(id);
}
export function upscalerReason() {
  return development ? null : catalog.upscaler();
}
export function storage() {
  const stat = statfsSync(data);
  return stat.bavail * stat.bsize;
}
export function availableSpace() {
  if (storage() < 2 * 1024 ** 3) throw new Problem(507, 'disk_full', '저장 공간이 2GiB 미만입니다.');
}
export function capabilities() {
  const file = join(root, 'docs/measurements.json');
  const measured = !development && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).cases : [];
  const results = join(root, 'docs/rewriter-measurements.json');
  const report = !development && existsSync(results) ? JSON.parse(readFileSync(results, 'utf8')) : null;
  const benchmarks =
    report?.engine === manifest('omni').engine && report?.base_revision === manifest('omni').revision
      ? report.summary
      : null;
  return {
    simulated: development,
    default_engine: 'auto',
    default_text_model: 'q8',
    text_models: development ? [] : textModels.map(id => {
      const issue = textReason(id);
      return { id, available: !issue, reason: issue, revision: textInfo(id).revision };
    }),
    engines: development ? [] : engineIds.map(id => ({
      id, ...probe(id), ...(id === 'pytorch' ? { gpu_memory_modes: gpuMemoryModes } : {}),
    })),
    limits,
    profiles: profiles.map((profile) => {
      const choices: Enhancer[] = isOmni(profile) ? ['heretic', 'builtin'] : ['builtin'];
      const availability = choices.map(id => ({ id, error: enhancerReason(id) }));
      const forEngine = (engine: ImageEngine, engineIssue: string | null) => availability.map(({ id, error }) => {
        const spec = enhancerSpec(profile, id);
        const issue = engineIssue || error;
        const stats = engine === 'mlx' ? benchmarks?.[profile]?.[id] : null;
        return {
          ...spec, available: !issue, reason: issue,
          tested: stats?.sha256 === spec.sha256 && stats?.revision === spec.revision ? stats : null,
        };
      });
      const engines = development ? [] : engineIds.map(id => {
        const issue = reason(profile, id);
        return { id, available: !issue, reason: issue, bits: 8,
          prompt_modes: ['direct', 'enhance'], enhancers: forEngine(id, issue) };
      });
      const { id: chosen, reason: problem } = development
        ? resolveEngine({ profile, mode: 'generate', prompt_mode: 'direct' })
        : selectEngine('auto', backend(), id => engines.find(e => e.id === id)!.reason);
      const tested = (chosen === 'mlx' ? measured : [])
        .filter(
          (x: { profile: string; precision: string }) => x.profile === profile && x.precision === 'float16',
        )
        .map(({ mode, width, height, refs, ref_size, mask, seconds, peak_gib }: Record<string, unknown>) => ({
          mode,
          width,
          height,
          refs,
          ref_size,
          mask,
          seconds,
          peak_gib,
        }));
      const enhancers = engines.find(e => e.id === chosen)?.enhancers ?? forEngine(chosen, problem);
      return {
        ...manifest(profile, undefined, 1, undefined, undefined, chosen),
        engines,
        ...(development ? { engine: 'preview', engine_id: 'preview' as const } : {}),
        available: !problem,
        reason: problem,
        tested,
        default_enhancer: defaultEnhancer(profile),
        enhancers,
      };
    }),
    modes: ['generate', 'edit', 'enhance'],
    prompt_modes: ['direct', 'enhance'],
    offline: true,
    gpu_memory_saver: development || backend() === 'cuda',
    queue_concurrency: 1,
    composition: { version: 1, max_elements: 16, pose: poseReady(), locate: !development &&
      profiles.some(p => !reason(p, 'mlx')) },
    upload_types: ['image/png', 'image/jpeg', 'image/webp'],
    reference_size: { single: singleReference, multiple: 512, choices: referenceSizes, auto: 'original' },
    edit_methods: ['lanczos', 'pad', 'ai'],
    upscaler: { ...catalog.upscalerSpec, reason: upscalerReason() },
    reference_note:
      '최대 10장까지 입력합니다. 4장과 10장 합성 시험에서는 일부 소재가 누락됐습니다. 정확한 구성이 필요하면 두 장씩 편집하고 결과를 확인하세요.',
  };
}

export function validate(obj: any, db: Store): Params {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return fail('JSON 객체가 필요합니다.');
  const allowed =
    'engine text_model pytorch_precision profile mode prompt prompt_mode enhancer source_job_id width height seed count references reference_size mask transparent strength lora_id lora_scale omni_scale edit_size restore_size edit_method restore_method gpu_memory_saver gpu_memory_mode composition locate'.split(
      ' ',
    );
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) fail('지원하지 않는 설정입니다. ' + key);
  const {
    engine = 'auto',
    text_model = 'q8',
    profile = 'turbo',
    mode = 'generate',
    prompt_mode = 'direct',
    enhancer = 'auto',
    source_job_id,
    width = 1024,
    height = 1024,
    seed = randomInt(0, 2147483644),
    count = 1,
    references: supplied = [],
    mask,
    prompt = obj.composition ? 'Preserve unrelated details of the target image.' : undefined,
    transparent = false,
    strength = 1,
  } = obj;
  if (obj.composition !== undefined && (mode !== 'edit' || prompt_mode !== 'direct'))
    fail('참조 합성은 편집에서 사용하세요. 보완한 문장은 먼저 검토하고 적용하세요.');
  if (obj.locate !== undefined && (obj.locate !== true || mode !== 'enhance' || supplied?.length !== 1 ||
      engine !== (development ? 'auto' : 'mlx') || obj.lora_id || enhancer !== 'builtin'))
    fail('이름으로 찾기는 기본 보완과 사진 한 장으로 실행하세요.');
  const target = obj.composition?.target;
  const references = target && Array.isArray(supplied) && supplied.includes(target)
    ? [target, ...supplied.filter((_, i) => i !== supplied.indexOf(target))] : supplied;
  if (!profiles.includes(profile)) fail('사용할 수 없는 모델입니다.');
  if (!['auto', ...engineIds].includes(engine)) fail('엔진은 auto, pytorch, mlx 중에서 선택하세요.');
  if (!textModels.includes(text_model) || (development && obj.text_model !== undefined))
    fail('문장 모델은 q8 또는 bf16을 선택하세요. 개발 모드에서는 생략하세요.');
  if (obj.pytorch_precision !== undefined &&
      (obj.pytorch_precision !== 'q8' || engine === 'mlx' || development))
    fail('이미지 모델은 Q8만 지원합니다. pytorch_precision 설정을 생략하세요.');
  if (development && engine !== 'auto')
    throw new Problem(503, 'engine_unavailable', '개발 모드에서는 실제 엔진을 실행할 수 없습니다.');
  if (!['generate', 'edit', 'enhance'].includes(mode) || !['enhance', 'direct'].includes(prompt_mode))
    fail('작업 종류나 문장 처리 방식을 확인하세요.');
  const rewriting = mode === 'enhance' || prompt_mode === 'enhance';
  if (obj.gpu_memory_mode !== undefined) {
    if (!gpuMemoryModes.includes(obj.gpu_memory_mode)) fail('GPU 메모리는 auto, speed, memory 중에서 선택하세요.');
    if (obj.gpu_memory_saver !== undefined) fail('GPU 메모리 설정은 한 가지만 지정하세요.');
    if (development || engine === 'mlx') fail('GPU 메모리 방식 선택은 PyTorch 전용입니다.');
  }
  if (obj.gpu_memory_saver !== undefined && typeof obj.gpu_memory_saver !== 'boolean')
    fail('GPU 메모리 절약 모드는 켜거나 끌 수 있습니다.');
  if (obj.gpu_memory_saver && !development && backend() !== 'cuda')
    fail('시스템 RAM을 활용하는 GPU 메모리 절약 모드는 NVIDIA 환경에서 사용할 수 있습니다.');
  const { edit_method = 'lanczos' } = obj;
  if (obj.reference_size !== undefined &&
      (mode !== 'edit' || !referenceSizes.includes(obj.reference_size)))
    fail('참조 해상도는 편집에서 자동 또는 ' + referenceSizes.slice(1).join(', ') + ' 기준으로 지정하세요.');
  const editSize = obj.edit_size === undefined ? 'off' : obj.edit_size;
  if ((mode !== 'edit' && (obj.edit_size !== undefined || obj.restore_size !== undefined)) ||
      !['off', 'auto', 'fast', 'balanced', 'quality'].includes(editSize) ||
      (obj.restore_size !== undefined && (editSize === 'off' || typeof obj.restore_size !== 'boolean')))
    fail('편집 크기와 원본 크기 복원 설정을 확인하세요.');
  if (!['lanczos', 'pad', 'ai'].includes(edit_method) ||
      (obj.edit_method !== undefined && editSize === 'off'))
    fail('편집 해상도 최적화를 켠 뒤 일반 확대, 여백만 또는 AI 확대를 선택하세요.');
  const canRestore = editSize !== 'off' && edit_method !== 'pad' && obj.restore_size !== false;
  if (obj.restore_method !== undefined &&
      (!canRestore || !['lanczos', 'ai'].includes(obj.restore_method)))
    fail('원본 해상도 복원을 켠 뒤 일반 복원 또는 AI 복원을 선택하세요. 여백만 추가할 때는 복원 방식이 필요하지 않습니다.');
  const { lora_id, lora_scale = 0.8, omni_scale = 1 } = obj;
  if (obj.omni_scale !== undefined) {
    if (!isOmni(profile)) fail('Omni 강도는 Omni에서만 조절할 수 있습니다.');
    if (typeof omni_scale !== 'number' || !(omni_scale > 0 && omni_scale <= 1))
      fail('Omni 강도는 0보다 크고 1 이하여야 합니다.');
  }
  if (lora_id !== undefined || obj.lora_scale !== undefined) {
    if (typeof lora_id !== 'string' || !/^lora_[a-f0-9]{32}$/.test(lora_id))
      fail('개인 LoRA는 등록 ID로 선택하세요.');
    if (typeof lora_scale !== 'number' || !(lora_scale > 0 && lora_scale <= 1))
      fail('LoRA 강도는 0보다 크고 1 이하여야 합니다.');
  }
  if ((!rewriting && obj.enhancer !== undefined) || !['auto', 'builtin', 'heretic'].includes(enhancer))
    fail('문장 보완 요청에만 auto, builtin, heretic을 지정하세요.');
  if (enhancer === 'heretic' && !isOmni(profile)) fail('Heretic 보완은 Omni에서 사용할 수 있습니다.');
  const resolved = rewriting ? (enhancer === 'auto' ? defaultEnhancer(profile) : enhancer) : undefined;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > limits.max_prompt)
    fail('문장은 1~4000자로 입력하세요.');
  if (
    ![width, height].every(
      (n) => Number.isInteger(n) && n >= limits.min_side && n <= limits.max_side && n % 32 === 0,
    )
  )
    fail('가로·세로는 256~2048 사이 32의 배수여야 합니다.');
  if (
    !Number.isInteger(count) ||
    count < 1 ||
    count > 4 ||
    !Number.isInteger(seed) ||
    seed < 0 ||
    seed + count - 1 > 2147483647
  )
    fail('장수 또는 시드 범위를 확인하세요.');
  if (
    typeof transparent !== 'boolean' ||
    typeof strength !== 'number' ||
    !(strength >= 0.15 && strength <= 1)
  )
    fail('투명도 또는 변경 강도를 확인하세요.');
  if (
    !Array.isArray(references) ||
    references.length > limits.max_references ||
    (mode === 'generate' && references.length) ||
    (mode === 'edit' && !references.length)
  )
    fail('편집에는 1~10장의 참조가 필요합니다. 생성에는 참조를 쓸 수 없습니다.');
  if (mode !== 'edit' && (mask !== undefined || strength !== 1))
    fail('마스크와 변경 강도는 편집에만 사용합니다.');
  const assets = [...references, ...(mask !== undefined ? [mask] : [])].map((key) => {
    if (typeof key !== 'string' || !/^asset_[a-f0-9]{32}$/.test(key))
      return fail('업로드한 이미지 ID를 사용하세요.');
    const a = db.getAsset(key);
    if (!a || !existsSync(pathOf(a))) return fail('이미지를 찾을 수 없습니다.');
    return a;
  });
  const composition = obj.composition === undefined ? undefined :
    checkComposition(obj.composition, assets.slice(0, references.length), db);
  if (mask && (assets[0].width !== assets.at(-1)!.width || assets[0].height !== assets.at(-1)!.height))
    fail('마스크 크기를 첫 참조 이미지와 맞춰 주세요.');
  if (edit_method === 'pad') {
    const { width: w, height: h } = assets[0];
    const side = editSize === 'quality' ? 1024 : editSize === 'balanced' ? 768 :
      editSize === 'fast' || references.length > 1 ? 512 : singleReference;
    if (Math.max(w, h) > 2048 || w * h > side ** 2 * 1.1)
      fail('원본이 작업 크기보다 큽니다. 해상도를 높이거나 일반 확대를 선택하세요.');
  }
  if (edit_method === 'ai' || obj.restore_method === 'ai') {
    const issue = upscalerReason();
    if (issue) throw new Problem(503, 'upscaler_unavailable', issue);
  }
  if (mode === 'enhance' && (count !== 1 || transparent))
    fail('문장 보완만 요청할 때는 투명 배경이나 여러 장을 선택할 수 없습니다.');
  if (source_job_id !== undefined) {
    const source =
      typeof source_job_id === 'string' && /^job_[a-f0-9]{32}$/.test(source_job_id)
        ? db.get(source_job_id)
        : undefined;
    if (
      rewriting ||
      source?.request.mode !== 'enhance' || source.request.locate ||
      source.state !== 'succeeded' ||
      source.request.profile !== profile ||
      (source.request.text_model ?? (source.model.engine_id === 'pytorch' ? 'bf16' : 'q8')) !== text_model ||
      (source.request.lora_id !== undefined && source.request.lora_id !== lora_id) ||
      JSON.stringify(source.request.references) !== JSON.stringify(references)
    )
      fail('이미지·문장 모델과 LoRA, 참조 이미지가 일치하는 보완 작업을 선택하세요.');
  }
  const { id: selected, reason: error } = resolveEngine({ profile, engine, mode, prompt_mode });
  if (error) throw new Problem(503, engine === 'auto' ? 'profile_unavailable' : 'engine_unavailable', error);
  if (selected !== 'pytorch' && obj.gpu_memory_mode !== undefined)
    fail('선택된 엔진은 MLX입니다. GPU 메모리 방식은 PyTorch에서만 지정할 수 있습니다.');
  if (selected !== 'pytorch' && obj.pytorch_precision !== undefined)
    fail('선택된 엔진은 MLX입니다. 모델 정밀도는 PyTorch에서만 지정할 수 있습니다.');
  const textIssue = textReason(text_model);
  if (textIssue) throw new Problem(503, 'text_model_unavailable', textIssue);
  const unavailable = enhancerReason(resolved);
  if (unavailable) throw new Problem(503, 'enhancer_unavailable', unavailable);
  availableSpace();
  return {
    ...(composition ? { composition } : {}),
    ...(obj.locate ? { locate: true } : {}),
    mode,
    engine,
    ...(!development ? { text_model } : {}),
    profile,
    ...(lora_id ? { lora_id, lora_scale } : {}),
    ...(isOmni(profile) ? { omni_scale } : {}),
    prompt_mode,
    enhancer: resolved,
    source_job_id,
    prompt,
    ...(editSize !== 'off' ? { edit_size: editSize, edit_method, restore_size: obj.restore_size ?? true } : {}),
    ...(canRestore ? { restore_method: obj.restore_method ?? 'lanczos' } : {}),
    ...(mode === 'edit' ? { reference_size: obj.reference_size ?? 'auto' } : {}),
    ...(selected === 'pytorch' ? { gpu_memory_mode: torchMemoryMode(obj), pytorch_precision: 'q8' as const }
      : { gpu_memory_saver: obj.gpu_memory_saver ?? (development || backend() === 'cuda') }),
    references,
    mask,
    strength,
    transparent,
    seed,
    count,
    width,
    height,
  };
}
