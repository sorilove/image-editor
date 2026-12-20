import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { groups, roles, conflict, type Composition } from '../dashboard/composition-types.js';
import { type Asset, type Job, type Store, pathOf, root } from './store.js';
import { fail } from './policy.js';

export const posePython = join(
  root,
  '.runtime/pose',
  process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
);
export function poseReady() {
  return (
    existsSync(posePython) &&
    ['yolox_l.onnx', 'dw-ll_ucoco_384.onnx'].every((name) => existsSync(join(root, 'models/dwpose', name)))
  );
}

const inRange = (n: unknown, lo: number, hi: number) =>
  typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;
function fields(v: unknown, names: string) {
  if (
    !v ||
    typeof v !== 'object' ||
    Array.isArray(v) ||
    Object.keys(v).some((k) => !names.split(' ').includes(k))
  )
    fail('참조 합성 설정을 확인하세요.');
}
export function compositionAssets(plan: Composition) {
  return [plan.protect, ...plan.elements.flatMap((e) => [e.source_mask, e.target_mask])].filter(
    (id): id is string => !!id,
  );
}
export function checkComposition(plan: Composition, assets: Asset[], db: Store) {
  fields(plan, 'version mode target elements protect resume');
  if (
    plan.version !== 1 ||
    !['staged', 'together'].includes(plan.mode) ||
    !Array.isArray(plan.elements) ||
    !plan.elements.length ||
    plan.elements.length > 16
  )
    return fail('합성할 요소를 1~16개 지정하세요.');
  const photos = new Map(assets.map((a) => [a.id, a]));
  const target = photos.get(plan.target);
  if (!target || assets.length < 2 || photos.size !== assets.length)
    return fail('대상 한 장과 다른 참조 사진을 선택하세요.');
  function mask(id: string | undefined, size: Asset) {
    if (id === undefined) return;
    const asset = typeof id === 'string' && /^asset_[a-f0-9]{32}$/.test(id) && db.getAsset(id);
    if (!asset || !existsSync(pathOf(asset)) || asset.width !== size.width || asset.height !== size.height)
      fail('합성 영역과 원본 사진의 가로·세로가 일치해야 합니다.');
  }
  mask(plan.protect, target);
  for (const e of plan.elements) {
    fields(
      e,
      'role source method note source_mask target_mask placement seam personal scale joints hands face detected',
    );
    const source = photos.get(e.source);
    if (
      !source ||
      source.id === target.id ||
      typeof e.role !== 'string' ||
      !Object.hasOwn(roles, e.role) ||
      !['paste', 'blend'].includes(e.method)
    )
      return fail('가져올 사진과 요소 종류를 확인하세요.');
    mask(e.source_mask, source);
    mask(e.target_mask, target);
    if (
      (e.note !== undefined && (typeof e.note !== 'string' || e.note.length > 300)) ||
      [e.seam, e.personal, e.hands, e.face].some((n) => n !== undefined && typeof n !== 'boolean') ||
      (e.scale !== undefined && !inRange(e.scale, 0.01, 1))
    )
      fail('요소 설명 또는 LoRA 설정을 확인하세요.');
    if (e.role === 'pose' && e.method !== 'blend') fail('포즈는 자연스럽게 그리기로 적용하세요.');
    if (
      e.joints !== undefined &&
      (e.role !== 'pose' ||
        !Array.isArray(e.joints) ||
        ![17, 133].includes(e.joints.length) ||
        e.joints.some((p) => !Array.isArray(p) || p.length !== 3 || p.some((n) => !inRange(n, 0, 1))) ||
        e.joints.slice(0, 17).filter((p) => p[2] >= 0.3).length < 3)
    )
      fail('관절 좌표를 확인하거나 포즈를 다시 추출하세요.');
    if (e.detected !== undefined) {
      fields(e.detected, 'model person target_person');
      const validPerson = (n: number) => Number.isInteger(n) && n >= 1 && n <= 10;
      if (
        !e.joints ||
        e.detected.model !== 'DWPose-384' ||
        !validPerson(e.detected.person) ||
        (e.detected.target_person !== undefined && !validPerson(e.detected.target_person))
      )
        fail('사진에서 추출한 인물 번호를 확인하세요.');
    }
    if (e.method === 'paste') {
      const b = e.placement;
      fields(b, 'x y width angle');
      if (
        !b ||
        !inRange(b.x, 0, 1) ||
        !inRange(b.y, 0, 1) ||
        !inRange(b.width, 0.01, 2) ||
        !inRange(b.angle, -180, 180)
      )
        fail('붙여 넣을 위치·크기·각도를 확인하세요.');
    } else if (e.placement !== undefined || e.seam) fail('배치와 경계 보정은 그대로 붙일 때 사용하세요.');
  }
  if (plan.resume !== undefined) {
    fields(plan.resume, 'job step');
    if (
      plan.mode !== 'staged' ||
      typeof plan.resume.job !== 'string' ||
      !/^job_[a-f0-9]{32}$/.test(plan.resume.job) ||
      !Number.isInteger(plan.resume.step) ||
      plan.resume.step < 1 ||
      plan.resume.step >= plan.elements.length
    )
      fail('다시 시작할 단계를 확인하세요.');
  }
  const warning = conflict(plan);
  if (warning) fail(warning);
  return plan;
}

// Only unchanged, completed work on the same canvas can be reused.
export function resumeStages(job: Job, db: Store) {
  const c = job.request.composition;
  if (!c?.resume) return;
  const { job: key, step } = c.resume;
  const old = db.historyEntry(key);
  const prior = old?.request.composition;
  const prefix = (c: Composition) =>
    JSON.stringify(
      c.elements.slice(0, step).map((e) => Object.entries(e).sort(([a], [b]) => a.localeCompare(b))),
    );
  if (
    !old ||
    !prior ||
    prior.mode !== 'staged' ||
    prior.target !== c.target ||
    prior.protect !== c.protect ||
    old.request.mask !== job.request.mask ||
    prefix(prior) !== prefix(c) ||
    (['count', 'width', 'height', 'edit_size', 'edit_method', 'seed'] as const).some(
      (k) => job.request[k] !== old.request[k],
    ) ||
    !old.stages ||
    old.stages.length < step ||
    old.stages
      .slice(0, step)
      .some((s) => s.outputs.length !== job.request.count || s.outputs.some((o) => !existsSync(pathOf(o))))
  )
    return fail('앞 단계 또는 작업 크기가 바뀌었습니다. 처음부터 다시 실행하세요.');
  return old.stages.slice(0, step);
}

export function stepCommand(job: Job, db: Store) {
  const c = job.request.composition!;
  const steps = groups(c);
  const part = job.stages?.length ?? 0;
  const last = job.stages?.at(-1);
  const elements = steps[part];
  const masks = Object.fromEntries(compositionAssets(c).map((id) => [id, pathOf(db.getAsset(id)!)]));
  const enabled = elements[0].personal !== false && !!job.request.lora_id;
  return {
    part,
    parts: steps.length,
    masks,
    elements,
    enabled,
    scale: enabled ? (elements[0].scale ?? job.request.lora_scale) : undefined,
    previous: last?.outputs.map(pathOf),
    prior_upscale: last?.upscale_sha256,
    prior_seconds: last?.upscaled_seconds,
  };
}
