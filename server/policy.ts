import { lstatSync, readFileSync, statfsSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomInt } from 'node:crypto';
import { backend, pythonPath, runtime } from '../scripts/platform.js';
import {
  root,
  data,
  development,
  hash,
  Store,
  pathOf,
  type Profile,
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
const groups = {
  turbo: ['turbo-q8', 'licenses/turbo'],
  omni: ['base-q8', 'loras/omni-v0.1', 'licenses/base'],
  base: ['base-q8', 'licenses/base'],
};
export function loadCatalog(folder: string) {
  const models = join(folder, 'models');
  const inventory = readFileSync(join(folder, 'models.lock.json'));
  const rewrites = readFileSync(join(folder, 'rewriters.lock.json'));
  const lock: Inventory = JSON.parse(inventory.toString());
  const rewriteLock: Inventory = JSON.parse(rewrites.toString());
  const modelHash = hash(inventory);
  const rewriteHash = hash(rewrites);
  return {
    lock,
    rewriteLock,
    image: (profile: Profile) => checkFiles(groups[profile], models, lock, modelHash, 'models'),
    enhancer: (id?: Enhancer) =>
      id === 'heretic' ? checkFiles([heretic], models, rewriteLock, rewriteHash, 'models:rewriters') : null,
  };
}
const catalog = loadCatalog(root);
export const singleReference = !development && runtime(root)?.singleReference === 512 ? 512 : 1024;
const { lock, rewriteLock } = catalog;
export const profiles = Object.keys(groups) as Profile[];
export const runtimeErrors: Partial<Record<Profile, string>> = {};
export const limits = {
  max_references: 10,
  max_bytes: 24 * 1024 * 1024,
  max_pixels: 16777216,
  max_count: 4,
  min_side: 256,
  max_side: 2048,
  alignment: 32,
  max_prompt: 4000,
};
export function defaultEnhancer(profile: Profile): Enhancer {
  return profile === 'omni' && process.env.ATELIER_OMNI_ENHANCER !== 'builtin' ? 'heretic' : 'builtin';
}

// Report lost literal text for review, without changing or filtering the prompt.
export function missingQuotes(original: string, rewritten: string) {
  const phrases = Array.from(original.matchAll(/"([^"\n]+)"|“([^”\n]+)”/g), (m) => m[1] ?? m[2]);
  return [...new Set(phrases.filter((s) => s.trim() && !rewritten.includes(s)))];
}

export function enhancerSpec(profile: Profile, id: Enhancer): EnhancerSpec {
  const info = id === 'heretic' ? rewriteLock[heretic] : lock[groups[profile][0]];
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

export function manifest(profile: Profile, enhancer?: Enhancer) {
  const [base, adapter] = groups[profile];
  return {
    profile,
    repo: lock[base].repo,
    revision: lock[base].revision,
    bits: 8,
    compute_precision: 'float16',
    ...(enhancer ? { enhancer: enhancerSpec(profile, enhancer) } : {}),
    engine: 'mflux@6fd387f1b8a847936aabcad472698ebef708797f',
    steps: profile === 'turbo' ? 8 : 35,
    cfg: profile === 'turbo' ? 1 : 5,
    negative_prompt: profile === 'turbo' ? null : ' ',
    adapter:
      profile === 'omni'
        ? {
            repo: lock[adapter].repo,
            revision: lock[adapter].revision,
            scale: 1,
            sha256: lock[adapter].files.find((i) => i.path.endsWith('.safetensors'))!.sha256,
          }
        : null,
  };
}

function checkFiles(
  names: string[],
  models: string,
  manifest: Inventory,
  receiptHash: string,
  repair: string,
) {
  for (const group of names) {
    const base = join(models, group);
    try {
      const receipt = JSON.parse(readFileSync(join(base, '.verified.json'), 'utf8'));
      if (receipt.lock !== receiptHash) throw Error();
      for (const entry of manifest[group].files) {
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
export function reason(profile: Profile) {
  if (runtimeErrors[profile]) return runtimeErrors[profile];
  if (!existsSync(pythonPath(root))) return 'npm run setup으로 Python 환경을 설치하세요.';
  if (development) return null;
  if (!backend()) return '이 환경에서는 npm run dev로 개발 모드를 실행하세요.';
  return catalog.image(profile);
}
export function enhancerReason(id?: Enhancer) {
  return development ? null : catalog.enhancer(id);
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
    limits,
    profiles: profiles.map((profile) => {
      const problem = reason(profile);
      const tested = measured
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
      const choices: Enhancer[] = profile === 'omni' ? ['heretic', 'builtin'] : ['builtin'];
      const enhancers = choices.map((id) => {
        const spec = enhancerSpec(profile, id);
        const issue = problem || enhancerReason(id);
        const stats = benchmarks?.[profile]?.[id];
        return {
          ...spec,
          available: !issue,
          reason: issue,
          tested: stats?.sha256 === spec.sha256 && stats?.revision === spec.revision ? stats : null,
        };
      });
      return {
        ...manifest(profile),
        ...(development ? { engine: 'preview' } : {}),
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
    queue_concurrency: 1,
    upload_types: ['image/png', 'image/jpeg', 'image/webp'],
    reference_size: { single: singleReference, multiple: 512 },
    reference_note:
      '최대 10장까지 입력합니다. 4장과 10장 합성 시험에서는 일부 소재가 누락됐습니다. 정확한 구성이 필요하면 두 장씩 편집하고 결과를 확인하세요.',
  };
}

export function validate(obj: any, db: Store): Params {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return fail('JSON 객체가 필요합니다.');
  const allowed =
    'profile mode prompt prompt_mode enhancer source_job_id width height seed count references mask transparent strength'.split(
      ' ',
    );
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) fail('지원하지 않는 설정입니다. ' + key);
  const {
    profile = 'turbo',
    mode = 'generate',
    prompt_mode = 'direct',
    enhancer = 'auto',
    source_job_id,
    width = 1024,
    height = 1024,
    seed = randomInt(0, 2147483644),
    count = 1,
    references = [],
    mask,
    prompt,
    transparent = false,
    strength = 1,
  } = obj;
  if (!profiles.includes(profile)) fail('사용할 수 없는 모델입니다.');
  if (!['generate', 'edit', 'enhance'].includes(mode) || !['enhance', 'direct'].includes(prompt_mode))
    fail('작업 종류나 문장 처리 방식을 확인하세요.');
  const rewriting = mode === 'enhance' || prompt_mode === 'enhance';
  if ((!rewriting && obj.enhancer !== undefined) || !['auto', 'builtin', 'heretic'].includes(enhancer))
    fail('문장 보완 요청에만 auto, builtin, heretic을 지정하세요.');
  if (enhancer === 'heretic' && profile !== 'omni') fail('Heretic 보완은 Omni에서 사용할 수 있습니다.');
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
  if (mask && (assets[0].width !== assets.at(-1)!.width || assets[0].height !== assets.at(-1)!.height))
    fail('마스크 크기를 첫 참조 이미지와 맞춰 주세요.');
  if (mode === 'enhance' && (count !== 1 || transparent))
    fail('문장 보완만 요청할 때는 투명 배경이나 여러 장을 선택할 수 없습니다.');
  if (source_job_id !== undefined) {
    const source =
      typeof source_job_id === 'string' && /^job_[a-f0-9]{32}$/.test(source_job_id)
        ? db.get(source_job_id)
        : undefined;
    if (
      rewriting ||
      source?.request.mode !== 'enhance' ||
      source.state !== 'succeeded' ||
      source.request.profile !== profile ||
      JSON.stringify(source.request.references) !== JSON.stringify(references)
    )
      fail('같은 모델과 참조로 완료된 문장 보완 작업만 원문 실행에 연결할 수 있습니다.');
  }
  const error = reason(profile);
  if (error) throw new Problem(503, 'profile_unavailable', error);
  const unavailable = enhancerReason(resolved);
  if (unavailable) throw new Problem(503, 'enhancer_unavailable', unavailable);
  availableSpace();
  return {
    mode,
    profile,
    prompt_mode,
    enhancer: resolved,
    source_job_id,
    prompt,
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
