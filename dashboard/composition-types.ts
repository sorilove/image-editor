export const roles = {
  pose: '포즈',
  top: '상의',
  bottom: '하의',
  dress: '원피스',
  outfit: '전체 의상',
  pattern: '색·무늬',
  hair: '머리',
  item: '소품',
  background: '배경',
  custom: '직접 지정',
} as const;
export type Role = keyof typeof roles;
export type Box = { x: number; y: number; width: number; angle: number };
export type Point = [number, number, number]; // x, y (0..1), confidence
export type Feature = {
  source: string;
  role: Role;
  method: 'blend' | 'paste';
  note?: string;
  source_mask?: string;
  target_mask?: string;
  placement?: Box;
  joints?: Point[];
  detected?: { model: 'DWPose-384'; person: number; target_person?: number };
  hands?: boolean;
  face?: boolean;
  seam?: boolean;
  personal?: boolean;
  scale?: number;
};
export type Composition = {
  version: 1;
  target: string;
  mode: 'staged' | 'together';
  elements: Feature[];
  protect?: string;
  resume?: { job: string; step: number };
};

export function groups(plan: Composition) {
  return plan.mode === 'together' ? [plan.elements] : plan.elements.map((e) => [e]);
}
export function usesModel(group: Feature[]) {
  return group.some((e) => e.method === 'blend' || e.seam);
}
export function label(group: Feature[]) {
  return group.map((e) => roles[e.role]).join(' + ');
}

export function conflict(plan: Composition) {
  const features = plan.elements;
  if (features.filter((e) => e.role === 'pose').length > 1) return '한 대상에는 포즈 한 개를 지정하세요.';
  if (plan.resume && plan.resume.step >= features.length) return '이어갈 요소를 하나 이상 추가하세요.';
  if (plan.mode !== 'together' || !features.length) return;
  const first = features[0];
  if (features.length > 9 || features.some((e) => e.method === 'paste'))
    return '한 번에 합성은 자연스럽게 그리기 방식으로 최대 9개까지 사용할 수 있습니다.';
  if (
    features.some(
      (e) =>
        (e.personal !== false) !== (first.personal !== false) ||
        (e.personal !== false && e.scale !== first.scale),
    )
  )
    return '단계별 합성으로 돌아가 내 LoRA의 사용 여부와 강도를 같게 맞춰 주세요.';
  if (features.some((e) => e.target_mask) && !features.every((e) => e.target_mask))
    return '한 번에 합성할 때는 모든 요소에 적용 영역을 지정하거나 모두 해제하세요.';
  const kinds = features.map((e) => e.role);
  if (
    ['top', 'bottom', 'dress', 'outfit', 'background', 'hair'].some(
      (k) => kinds.filter((r) => r === k).length > 1,
    ) ||
    (kinds.includes('outfit') && kinds.some((k) => k === 'top' || k === 'bottom' || k === 'dress')) ||
    (kinds.includes('dress') && (kinds.includes('top') || kinds.includes('bottom')))
  )
    return '겹치는 의상이나 특징은 단계별로 순서를 지정해 주세요.';
}
