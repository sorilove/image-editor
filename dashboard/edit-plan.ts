import type { Asset, Params } from '../server/store.js';

type Method = NonNullable<Params['edit_method']>;
type Preset = NonNullable<Params['edit_size']>;
type Sizes = {
  side: number;
  content_width: number;
  content_height: number;
  work_width: number;
  work_height: number;
};
export type Plans = Record<Exclude<Preset, 'off'> | 'auto_multiple' | 'auto_high' | 'auto_low',
  Record<Method, Sizes | null>>;
type Options = {
  preset: Preset;
  referenceSize?: Params['reference_size'];
  method: Method;
  restore: boolean;
  aiRestore: boolean;
  multiple: boolean;
  masked: boolean;
  simulated: boolean;
  width: number;
  height: number;
};

// Qwen rounds each reference axis to a multiple of 32, using Python's ties-to-even rule.
export function referencePixels(side: number, width: number, height: number) {
  const ratio = width / height;
  const w = Math.sqrt(side * side * ratio);
  const grid = (value: number) => {
    const n = value / 32;
    const lower = Math.floor(n);
    const rounded = n - lower === 0.5 && lower % 2 === 0 ? lower : Math.round(n);
    return Math.max(32, rounded * 32);
  };
  return { side, width: grid(w), height: grid(w / ratio) };
}

// Match worker/native_reference.py. One grid per original, even for mixed sizes.
export function originalReference({ width, height }: Pick<Asset, 'width' | 'height'>) {
  const scale = Math.max(1, 256 / Math.sqrt(width * height));
  let w = Math.ceil(width * scale / 32) * 32;
  let h = Math.ceil(height * scale / 32) * 32;
  if (w * h > 4096 ** 2) {
    w = Math.floor(width / 32) * 32;
    h = Math.floor(height / 32) * 32;
  }
  return { side: 'auto' as const, width: w, height: h };
}

export function describeEdit(source: Pick<Asset, 'width' | 'height'>, plans: Plans | undefined, opts: Options) {
  const { preset, method, multiple, simulated } = opts;
  const steps: [string, number, number][] = [];
  const notes: string[] = [];
  const { width, height } = source;
  const auto = preset === 'auto';
  const requested = typeof opts.referenceSize === 'number' ? opts.referenceSize : undefined;
  const plan = { steps, notes, label: '', error: '', mayRestore: true,
    reference: undefined as ReturnType<typeof referencePixels | typeof originalReference> | undefined };
  steps.push([multiple ? '기준 원본 ①' : '원본', width, height]);
  if (!requested) plan.reference = originalReference(source);
  if (preset === 'off') {
    plan.label = '직접 설정';
    if (requested) plan.reference = referencePixels(requested, width, height);
    if (![opts.width, opts.height].every(n => n >= 256 && n <= 2048 && n % 32 === 0))
      plan.error = '가로와 세로를 256~2048 사이의 32 배수로 입력하세요.';
    else steps.push(['편집 후 저장', opts.width, opts.height]);
    return plan;
  }
  if (!plans) {
    plan.label = '계산 중…';
    return plan;
  }
  const normal = plans[auto && multiple ? 'auto_multiple' : preset][method];
  const high = auto && !multiple ? plans.auto_high[method] : null;
  const size = normal ?? high;
  if (!size) {
    plan.label = '크기 확인 필요';
    plan.error = '원본을 그대로 넣을 공간이 부족합니다. 작업 해상도를 높이거나 일반 확대를 선택하세요.';
    return plan;
  }
  plan.label = (auto ? '자동 예상 · ' : '') + size.side + ' 기준';
  const { content_width: cw, content_height: ch, work_width: w, work_height: h } = size;
  if (requested) plan.reference = referencePixels(requested, w, h);
  if (method === 'pad' && requested && requested !== size.side)
    notes.push('작업 화면에는 원본을 그대로 놓고, 모델이 읽는 참조만 별도로 조정합니다.');
  const padded = w !== cw || h !== ch;
  const smaller = cw < width || ch < height;
  const larger = cw > width || ch > height;
  const restore = opts.restore && method !== 'pad';
  const low = auto ? plans.auto_low[method] : null;
  plan.mayRestore = smaller || !!low && (low.content_width < width || low.content_height < height);

  // Real-ESRGAN produces a 4x intermediate. The final fit and alpha use regular resampling.
  function aiStep(x: number, y: number, label: string) {
    if (!simulated) steps.push([label, x * 4, y * 4]);
    else notes.push('개발 모드에서는 AI 단계를 일반 확대로 대신합니다.');
  }
  if (smaller) steps.push(['비율 유지 축소', cw, ch]);
  if (larger) {
    if (method === 'ai') {
      aiStep(width, height, 'AI 4배 확대');
      if (simulated || width * 4 !== cw || height * 4 !== ch) steps.push(['작업 크기 조정', cw, ch]);
    } else steps.push(['일반 확대', cw, ch]);
  }
  steps.push([padded ? '여백 추가 후 편집' : '편집', w, h]);
  if (padded) steps.push(['여백 제거', cw, ch]);
  if (restore && smaller) {
    if (opts.aiRestore) {
      aiStep(cw, ch, 'AI 4배 복원');
      if (width > cw * 4 || height > ch * 4) notes.push('4배를 넘는 구간은 일반 확대로 맞춥니다.');
    } else steps.push(['일반 확대 복원', width, height]);
  }
  if (restore && larger) steps.push(['원본 크기로 축소', width, height]);
  const saveOriginal = restore || method === 'pad';
  steps.push([saveOriginal ? '원본 크기 저장' : '작업 크기 저장',
    saveOriginal ? width : cw, saveOriginal ? height : ch]);
  if (auto) {
    if (!normal || !low || (method === 'pad' && !plans.auto_multiple.pad))
      notes.push('메모리가 부족하면 원본이 들어가지 않을 수 있습니다. 고정 해상도를 권합니다.');
    else if (low.work_width !== w || low.work_height !== h)
      notes.push('GPU 여유가 적으면 ' + low.work_width + ' × ' + low.work_height + '에서 편집할 수 있습니다.');
    if (high && high.side > size.side) notes.push('GPU 여유에 따라 작업 크기가 커질 수 있습니다.');
  }
  if (opts.masked && saveOriginal) notes.push('저장 전 마스크의 검은 영역을 원본 픽셀로 되돌립니다.');
  return plan;
}
