import { decorate, icon } from './icons.js';
import type { Composer } from './composition.js';
import { describeEdit, originalReference, referencePixels, type Plans } from './edit-plan.js';
import { openSettings, setupLayout } from './layout.js';
import type { Settings } from './presets.js';
import type { Asset, Job, Params, Profile, Enhancer, ImageEngine, EngineChoice, TextModel } from '../server/store.js';
import type { HistoryPreview, HistoryResult } from '../server/history.js';
import type { outputLocation } from '../server/output-folder.js';
import type { Personal } from '../server/training.js';
import type { agentGuide } from '../server/guide.js';

type Picture = Job['outputs'][number];
type Selection = { job: Job; pic: Picture };
type Measurement = {
  mode: string;
  width: number;
  height: number;
  refs: number;
  ref_size: number | null;
  mask: boolean;
  seconds: number;
};
type EnhancementChoice = { id: Enhancer; available: boolean; reason: string | null };
type Capability = {
  profile: Profile;
  engine_id?: ImageEngine | 'preview';
  engines?: { id: ImageEngine; available: boolean; reason: string | null; prompt_modes?: string[];
    enhancers?: EnhancementChoice[] }[];
  steps: number;
  cfg: number;
  available: boolean;
  reason: string;
  tested: Measurement[];
  default_enhancer: Enhancer;
  enhancers: EnhancementChoice[];
};
type AgentKey = { id: string; name: string; created: number };
const $ = <T extends HTMLElement = HTMLElement>(key: string) => document.getElementById(key) as T;
const input = (key: string) => $<HTMLInputElement>(key);
const button = (key: string) => $<HTMLButtonElement>(key);
const select = (key: string) => $<HTMLSelectElement>(key);
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', cls = '') => {
  const e = document.createElement(tag);
  e.textContent = text;
  e.className = cls;
  return e;
};
const click = (e: HTMLElement, handler: () => unknown) =>
  (e.onclick = () => {
    Promise.resolve().then(handler).catch(notify);
  });
function makeBtn(label: string, handler: () => unknown, cls = 'surface') {
  const b = el('button', label, cls);
  click(b, handler);
  return b;
}
const bind = (key: string, handler: () => unknown) => click($(key), handler);
const hide = (key: string, hidden: boolean) => ($(key).hidden = hidden);
const set = (key: string, value: string) => ($(key).textContent = value);
const on = (node: HTMLElement, state: boolean) => {
  node.classList.toggle('on', state);
  node.setAttribute('aria-pressed', String(state));
};
const promptBox = $<HTMLTextAreaElement>('prompt');
const profile = () => select('profile').value as Profile;
const engineChoice = () => select('engine').value as EngineChoice;
const engineNames = { mlx: 'MLX', pytorch: 'PyTorch CUDA', preview: '미리보기' };
let devices: { id: ImageEngine; device?: string; vram_mib?: number; gpu_memory_modes?: string[] }[] = [];
function appliedEngine(job: Job) {
  return job.metrics?.applied_engine ?? job.model.engine_id ?? (job.model.engine === 'preview' ? 'preview' : 'mlx');
}
let textModels: { id: TextModel; available: boolean; reason: string | null }[] = [];
const textChoice = () => select('textModel').value as TextModel;
const textLabel = (id: TextModel) => id === 'bf16' ? 'BF16' : 'Q8';
function appliedText(job: Job): TextModel {
  return job.metrics?.text_model ?? job.model.text_model ?? job.request.text_model ??
    (appliedEngine(job) === 'pytorch' ? 'bf16' : 'q8');
}
function textControl() {
  hide('textModelRow', !textModels.length);
  if (!textModels.length) return;
  const field = select('textModel');
  for (const node of Array.from(field.options)) {
    const option = textModels.find(o => o.id === node.value);
    node.disabled = !option?.available;
    node.title = option?.reason || '';
  }
  const unavailable = textModels.filter(o => !o.available);
  set('textModelHint', unavailable.length
    ? unavailable.map(o => textLabel(o.id) + ' · ' + o.reason).join(' ')
    : '그림을 그릴 때 문장을 읽고, 보완과 번역에도 사용합니다.');
  return textModels.find(o => o.id === field.value)?.reason;
}
function engineControl(p?: Capability) {
  const options = p?.engines || [];
  hide('engineRow', !options.length);
  if (!options.length) return;
  const field = select('engine');
  const automatic = p?.available && p.engine_id ? engineNames[p.engine_id] : '';
  field.options[0].text = automatic ? '자동 · ' + automatic : '자동';
  for (const option of options) {
    const node = field.querySelector<HTMLOptionElement>('option[value="' + option.id + '"]')!;
    node.disabled = !option.available;
    node.title = option.reason || '';
  }
  const selected = options.find(o => o.id === (field.value === 'auto' ? p?.engine_id : field.value));
  const problems = options.filter(o => !o.available).map(o => engineNames[o.id] + ' · ' + o.reason);
  hide('engineIssues', !problems.length);
  set('engineReason', problems.join('\n'));
  const hardware = devices.find(d => d.id === selected?.id);
  const label = hardware?.device?.replace(/^NVIDIA (GeForce )?/, '');
  set('engineHint', !p?.available ? '' : selected?.reason ||
    [label, hardware?.vram_mib ? Math.round(hardware.vram_mib / 1024) + ' GiB' : ''].filter(Boolean).join(' · '));
  saverHint();
  return engineChoice() === 'auto' ? undefined : selected?.reason;
}
const dialog = $<HTMLDialogElement>('dialog'),
  content = $('content');
const confirmation = $<HTMLDialogElement>('confirmAction');
function confirmAction(
  title: string,
  description: string,
  action: string,
  pictures: Picture[] = [],
  plan?: HistoryPreview,
) {
  if (confirmation.open) return Promise.resolve(false);
  set('confirmTitle', title);
  set('confirmDescription', description);
  const toggle = input('deleteFiles');
  toggle.checked = false;
  toggle.disabled = !plan?.files;
  hide('historyFileOption', !plan || (!plan.files && !plan.protected_files));
  const update = () => {
    set('accept', toggle.checked ? '기록과 파일 삭제' : action);
    if (!plan) return;
    const kept = plan.protected_files;
    const note = toggle.checked
      ? '결과 파일 ' + plan.files + '장을 영구 삭제합니다. 작업 전체 삭제 시 중간 결과도 포함됩니다. 휴지통에서 복구할 수 없습니다.'
      : '이미지 파일은 그대로 둡니다.';
    const protectedNote = kept
      ? '\n다른 작업이나 학습에서 쓰는 ' +
        kept +
        '장은 ' +
        (toggle.checked ? '파일과 기록을 모두 남깁니다.' : '기록만 삭제할 수 있습니다.')
      : '';
    set('fileNotice', note + protectedNote);
  };
  toggle.onchange = update;
  update();
  $('confirmPictures').replaceChildren(
    ...pictures.map((pic) => {
      const thumb = img(pic.id, '삭제할 기록', 'checker');
      thumb.loading = 'lazy';
      return thumb;
    }),
  );
  confirmation.returnValue = '';
  confirmation.showModal();
  return new Promise<boolean>((resolve) => {
    confirmation.onclose = () => {
      $('confirmPictures').replaceChildren();
      resolve(confirmation.returnValue === 'confirmed');
    };
  });
}
const modelName = {
  turbo: 'Turbo', base: '일반판', omni: 'Omni 35단계',
  'omni-turbo-8': 'Omni Turbo 8단계', 'omni-turbo-4': 'Omni Turbo 4단계',
};
const isOmni = (value: Profile) => value.startsWith('omni');
const percent = (scale: number) => Math.round(scale * 100) + '%';
function personalLabel(job: Job) {
  return (job.model.adapter?.name ?? '내 LoRA') + ' ' + percent(job.request.lora_scale ?? 0.8);
}
function jobModelLabel(job: Job) {
  const r = job.request;
  const strength = isOmni(r.profile) ? ' ' + percent(r.omni_scale ?? 1) : '';
  return modelName[r.profile] + strength + (r.lora_id ? ' · ' + personalLabel(job) : '') +
    ' · ' + engineNames[appliedEngine(job)] +
    (appliedEngine(job) === 'pytorch' ? (job.model.bits === 8 ? ' Q8' : ' BF16') : '');
}
const enhancerName = { builtin: '기본', heretic: 'Heretic' };
let override: Enhancer | undefined;
let referenceChoices: NonNullable<Params['reference_size']>[] = [];
let upscalerIssue: string | null = null;
const memorySaver = () => !$('gpuSaverRow').hidden && input('gpuSaver').checked;
const memoryNames = { auto: '자동', speed: '속도 우선', memory: '메모리 절약' };
const offloadNames = { model: '모델 전체 유지', group: '모델 일부 유지', sequential: '작은 단위로 전송' };
const memoryMode = () => select('gpuMemoryMode').value as keyof typeof memoryNames;
const legacyMemory = (saver?: boolean) => saver === undefined ? 'auto' : saver ? 'memory' : 'speed';
function hasTorchModes(engine = engineChoice(), selected = profile()) {
  const id = engine === 'auto' ? profiles.find(p => p.profile === selected)?.engine_id : engine;
  return id === 'pytorch' && devices.some(d => d.id === id && d.gpu_memory_modes?.includes('auto'));
}
function saverHint() {
  const torch = hasTorchModes();
  hide('torchMemory', !torch);
  hide('mlxMemory', torch);
  set('gpuSaverHint', simulated ? '개발 모드에서는 모델을 옮기지 않습니다.' :
    torch ? {
      auto: '남은 메모리와 이미지 크기에 맞춰 GPU에 유지할 모델의 양을 정합니다.',
      speed: '그리는 동안 모델 전체를 GPU에 유지합니다. 메모리가 부족하면 작업이 중단될 수 있습니다.',
      memory: '모델을 작은 단위로 나눠 GPU에 올립니다. 처리 시간이 더 걸릴 수 있습니다.',
    }[memoryMode()] :
    memorySaver() ? '사용하지 않는 모델을 시스템 RAM에 보관합니다. 모델을 옮기는 시간이 추가됩니다.'
      : '시스템 RAM을 사용해 GPU 전용 메모리를 아낍니다.');
}
const methodNames = { lanczos: '일반 확대', pad: '여백만 추가', ai: 'AI 확대' };
const editMethod = () => select('editMethod').value as NonNullable<Params['edit_method']>;
function referenceSize(): NonNullable<Params['reference_size']> {
  const selected = select('referenceSize').value;
  return referenceChoices.find(size => String(size) === selected) ?? 'auto';
}
let personal: (Personal & { available: boolean })[] = [];
function chosenLoRA() {
  return personal.find((a) => a.available && a.id === select('personal').value);
}
let autoPrefix = '';
function effectivePrompt(text: string) {
  const trigger = chosenLoRA()?.trigger;
  if (!trigger || !text.trim()) return text;
  const word = trigger.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?<![\\p{L}\\p{N}_])' + word + '(?![\\p{L}\\p{N}_])', 'u').test(text)
    ? text
    : trigger + ', ' + text;
}
// Remove only a prefix the editor supplied, never the user's own wording.
function detachPrefix() {
  if (autoPrefix && promptBox.value.startsWith(autoPrefix))
    promptBox.value = promptBox.value.slice(autoPrefix.length);
  autoPrefix = '';
}
function applyTrigger() {
  detachPrefix();
  const next = effectivePrompt(promptBox.value);
  if (next !== promptBox.value && next.length <= promptBox.maxLength) {
    autoPrefix = chosenLoRA()!.trigger + ', ';
    promptBox.value = next;
  }
}
let trainingEnabled = false;
let applied: { job: Job; value: string } | undefined;
function selectedEnhancer(): Enhancer {
  const current = profiles.find((p) => p.profile === profile());
  return (isOmni(profile()) && override) || current?.default_enhancer || 'builtin';
}
function matchesInput(job: Job) {
  const r = job.request;
  return (
    r.profile === profile() &&
    (!textModels.length || appliedText(job) === textChoice()) &&
    r.lora_id === chosenLoRA()?.id &&
    editing === r.references.length > 0 &&
    (!editing || JSON.stringify(r.references) === JSON.stringify(references.map((a) => a.id)))
  );
}
const stateName = {
  succeeded: '완료',
  failed: '실패',
  cancelled: '취소됨',
  queued: '대기',
  running: '작업 중',
  cancelling: '취소 중',
  interrupted: '중단됨',
};
const ratios = [
  [1, 1],
  [4, 3],
  [3, 4],
  [16, 9],
  [9, 16],
];
let ratio = 0,
  editing = false,
  count = 1,
  references: Asset[] = [],
  mask: Asset | undefined;
let simulated = false,
  profiles: Capability[] = [],
  busy = 0,
  jobs: Job[] = [],
  samples: Job[] = [],
  selected: Selection | undefined;
let example = true,
  watched: Job | undefined,
  events: EventSource | undefined,
  toastTimer = 0,
  jobTimer = 0;
const drafts = ['', ''];
let composer: Composer | undefined;
async function setupComposer() {
  const { Composer } = await import('./composition.js');
  composer = new Composer({
  photos: () => references, image: img, upload, api, button: makeBtn, modal, refresh: form,
  model: () => {
    const selected=engineChoice();
    const applied=selected==='auto'?profiles.find(p=>p.profile===profile())?.engine_id:selected;
    return [applied?engineNames[applied]:'엔진 자동',modelName[profile()],
      textModels.length ? '문장 ' + textLabel(textChoice()) : '',
      isOmni(profile())?'Omni '+input('omniScale').value+'%':'',
      profile().startsWith('omni-turbo')?'가속 LoRA 100%':'',
      '참조 '+(referenceSize()==='auto'?'원본':referenceSize()+' 기준')].filter(Boolean).join(' · ');
  },
  strength: () => +input('loraScale').value / 100,
  lora: () => {
    const a=chosenLoRA();
    return a?a.name+' · '+a.sha256.slice(0,8):undefined;
  },
  plan: () => [...$('planSteps').children].map(row => [...row.children].map(n => n.textContent).join(' ')).join(' → '),
  moveFirst(i) {
    references.unshift(...references.splice(i,1));
    mask = undefined;
    applied = undefined;
    suggestSize(references[0]);
    redrawRefs();
  },
  async locate(id, prompt) {
    let j = await api<Job>('jobs','POST',{mode:'enhance',engine:simulated?'auto':'mlx',profile:profile(),
      ...(textModels.length ? { text_model: textChoice() } : {}),
      references:[id], enhancer:'builtin', prompt, locate:true, gpu_memory_saver:memorySaver()});
    while (pending(j)) {
      await new Promise(resolve=>setTimeout(resolve,800));
      j = await api<Job>('jobs/'+j.id);
    }
    if (!j.located) throw Error(j.error || '선택할 영역을 찾지 못했습니다.');
    return j.located;
  },
});
}
const src = (id: string) => (id.startsWith('asset_') ? '/v1/assets/' + id : '/v1/examples/' + id);
const pending = (j: Job) => ['running', 'queued', 'cancelling'].includes(j.state);
function notify(message: unknown) {
  const text = message instanceof Error ? message.message : String(message);
  if (dialog.open) {
    content.querySelector('.notice')?.remove();
    const msg = el('p', text, 'hint notice');
    content.append(msg);
    msg.scrollIntoView({ block: 'nearest' });
    return;
  }
  set('toast', text);
  hide('toast', false);
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => hide('toast', true), 3800);
}
async function api<T>(
  path: string,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<T> {
  const data = body instanceof Blob ? body : body === undefined ? undefined : JSON.stringify(body);
  if (typeof data === 'string') headers['Content-Type'] = 'application/json';
  const res = await fetch('/v1/' + path, { method, body: data, headers });
  const obj = await res.json();
  if (!res.ok) throw Error(obj.message || '서버에서 오류가 발생했습니다.');
  return obj;
}
function modal(title: string, large = false) {
  dialog.classList.remove('learning');
  clearInterval(jobTimer);
  set('title', title);
  content.replaceChildren();
  dialog.classList.toggle('large', large);
  dialog.classList.remove('review', 'comparing', 'sideBySide');
  if (!dialog.open) dialog.showModal();
}
function img(id: string, label: string, cls = '') {
  const image = el('img', '', cls);
  image.src = src(id);
  image.alt = label;
  return image;
}
function copy(value: string) {
  return navigator.clipboard.writeText(value).then(() => notify('복사했습니다.'));
}
function preview() {
  const text = promptBox.value;
  if (!text.startsWith(autoPrefix)) autoPrefix = '';
  if (applied && (text !== applied.value || !matchesInput(applied.job))) applied = undefined;
  const actual = effectivePrompt(text);
  const transparent = input('transparent').checked;
  set('length', actual.length + ' / 4000');
  hide('applied', !transparent && !(chosenLoRA() && text.trim()));
  set(
    'actual',
    transparent
      ? 'This is an RGBA image with transparency. ' +
          actual +
          ' The image has alpha channel and the background is transparent.'
      : actual,
  );
}
function optimizedEdit() {
  return editing && select('editSize').value !== 'off';
}
const pixels = (w: number, h: number) => w + ' × ' + h;
const fileSizes = new WeakMap<Asset, number>();
function referenceInfo(a: Asset, i: number) {
  const bytes = fileSizes.get(a) ?? a.bytes;
  const size = bytes < 1024 ** 2 ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes / 1024 ** 2).toFixed(2) + ' MiB';
  const mp = a.width * a.height / 1e6;
  const row = el('p');
  row.append(el('b', (i ? '참조 ' + (i + 1) : '기준') + ' · ' + pixels(a.width, a.height) + ' px'),
    el('span', (mp < 0.01 ? '0.01 미만' : mp.toFixed(2)) + ' MP · ' + size));
  row.title = (fileSizes.has(a) ? '입력 파일' : '저장된 PNG') + ' · ' + bytes.toLocaleString('ko-KR') + '바이트';
  return row;
}
type PlanState = { sizes?: Plans; error?: string };
const editPlans = new WeakMap<Asset, PlanState>();
let planError = '';
function fetchPlans(first: Asset) {
  const state: PlanState = {};
  editPlans.set(first, state);
  api<Plans>('assets/' + first.id + '/edit-plans')
    .then(sizes => { state.sizes = sizes; })
    .catch(() => { state.error = '예상 크기를 가져오지 못했습니다.'; })
    .finally(() => {
      if (editing && first === references[0]) dimensions();
    });
  return state;
}
function aiRestoreSelected() {
  return optimizedEdit() && editMethod() !== 'pad' && input('restoreSize').checked &&
    !input('aiRestore').disabled && input('aiRestore').checked;
}
function showPlan(width: number, height: number) {
  const first = references[0];
  const optimized = optimizedEdit();
  const canRestore = optimized && editMethod() !== 'pad' && input('restoreSize').checked;
  hide('restoreMethodRow', !canRestore);
  hide('editPlan', !editing || !first);
  const state = optimized && first ? editPlans.get(first) ?? fetchPlans(first) : undefined;
  const plan = editing && first ? describeEdit(first, state?.sizes, {
    width, height, simulated,
    preset: select('editSize').value as NonNullable<Params['edit_size']>,
    referenceSize: referenceSize(),
    method: editMethod(), restore: input('restoreSize').checked, aiRestore: input('aiRestore').checked,
    multiple: references.length > 1, masked: !!mask,
  }) : undefined;
  input('aiRestore').disabled = plan?.mayRestore === false;
  set('restoreHint', input('aiRestore').disabled
    ? '이 작업에서는 원본으로 되돌릴 때 확대가 필요 없습니다.'
    : aiRestoreSelected()
      ? upscalerIssue || '축소 편집한 결과만 Real-ESRGAN으로 키웁니다. 글자나 질감이 달라질 수 있습니다.'
      : '원본이 더 크면 일반 방식으로 확대합니다.');
  planError = plan?.error ?? '';
  if (!plan) return;
  set('planPreset', state?.error ? '계산 실패' : '작업 · ' + plan.label);
  hide('planReference', !plan.reference);
  if (plan.reference) {
    const label = plan.reference.side === 'auto' ? '원본 기준' : plan.reference.side + ' 기준';
    set('planReferenceLabel', (references.length > 1 ? '참조 1' : '모델 참조') + ' · ' + label);
    set('planReferencePixels', pixels(plan.reference.width, plan.reference.height));
  }
  const originals = plan.reference?.side === 'auto' ? references.map(originalReference) : [];
  $('otherReferences').replaceChildren(...originals.slice(1).map(({ width, height }, i) => {
    const row = el('div', '', 'row');
    row.append(el('span', '참조 ' + (i + 2) + ' · 원본 기준'), el('b', pixels(width, height)));
    return row;
  }));
  if (originals.some((s, i) => s.width < references[i].width || s.height < references[i].height))
    plan.notes.push('모델의 최대 픽셀 수에 맞게 참조를 조금 줄입니다.');
  if (originals.some((s, i) => s.width > references[i].width || s.height > references[i].height))
    plan.notes.push('모델의 32픽셀 단위와 최소 면적에 맞게 참조의 가장자리를 연장합니다.');
  if (originals.some(s => s.width * s.height > 1024 ** 2))
    plan.notes.push('큰 원본은 GPU 메모리가 더 필요합니다. 부족하면 참조 해상도를 낮춰 주세요.');
  $('planSteps').replaceChildren(...plan.steps.map(([label, w, h]) => {
    const item = el('li');
    item.append(el('span', label), el('b', pixels(w, h)));
    return item;
  }));
  const note = plan.error || state?.error || plan.notes.join('\n');
  hide('planNote', !note);
  $('planNote').classList.toggle('problem', !!plan.error || !!state?.error);
  set('planNote', note);
  hide('retryPlan', !state?.error);
}
function dimensions() {
  hide('editSizing', !editing);
  hide('manualSize', optimizedEdit());
  hide('editMethodRow', !optimizedEdit());
  hide('restoreRow', !optimizedEdit() || editMethod() === 'pad');
  const preset = select('editSize').value;
  const pad = editMethod() === 'pad';
  const ref = referenceSize();
  const multi = references.length > 1;
  set('referenceSizeHint', ref === 'auto'
    ? '각 사진을 원본 크기로 읽습니다. 작업 크기와 저장 크기는 별도로 정합니다.'
    : (multi ? '모든 참조에 같은 기준을 적용합니다.' : '참조를 읽는 크기만 바뀝니다.') +
      (ref > 1024 ? ' GPU 메모리가 더 필요하고 처리 시간이 길어질 수 있습니다.'
        : ref === 1024 || (multi && ref > 512) ? ' GPU 메모리 사용량이 커질 수 있습니다.' : ''));
  set('editMethodHint', pad
    ? '첫 이미지를 늘리지 않고 가장자리를 연장합니다. 편집 후 여백을 잘라냅니다.'
    : editMethod() === 'ai'
      ? upscalerIssue || (simulated
        ? '개발 모드에서는 일반 확대를 사용해 미리 봅니다.'
        : '첫 이미지를 확대할 때만 AI를 사용합니다. 글자나 무늬가 바뀔 수 있습니다.')
      : '첫 이미지를 비율에 맞춰 일반 보간법으로 조정합니다.');
  const hint = !optimizedEdit() ? '아래에서 출력 크기를 직접 지정하세요.' :
    !references.length ? '첫 참조 이미지를 넣으면 작업 계획을 표시합니다.' :
    preset === 'auto' ? '작업 크기는 실행 시 GPU 여유에 따라 정해집니다.' :
    preset === 'quality' ? 'GPU 메모리 사용량이 큽니다.' : '';
  hide('editSizeHint', !hint);
  set('editSizeHint', hint);
  const n = Number(select('res').value),
    custom = !n;
  hide('custom', !custom);
  if (!custom) {
    const [a, b] = ratios[ratio];
    input('width').value = String(Math.round((n * a) / Math.max(a, b) / 32) * 32);
    input('height').value = String(Math.round((n * b) / Math.max(a, b) / 32) * 32);
  }
  const w = +input('width').value,
    h = +input('height').value;
  showPlan(w, h);
  Array.from($('ratios').children).forEach((b, i) => on(b as HTMLElement, !custom && i === ratio));
  // Show observations only for a matching mode, input budget and canvas.
  const times =
    profiles
      .find((x) => x.profile === profile())
      ?.tested.filter(
        (m) =>
          m.width === w &&
          m.height === h &&
          m.mode === (editing ? 'edit' : 'generate') &&
          (!editing ||
            (m.refs === references.length &&
              m.mask === !!mask &&
              m.ref_size === ref &&
              input('strength').value === '100')),
      )
      .map((x) => x.seconds)
      .sort((a, b) => a - b) || [];
  const mid = Math.floor(times.length / 2);
  const duration = times.length
    ? Math.round((times[mid] + times[Math.floor((times.length - 1) / 2)]) / 2)
    : 0;
  const timing = duration && !memorySaver() && engineChoice() !== 'pytorch'
    ? ' · 실측 ' + (duration >= 60 ? Math.floor(duration / 60) + '분 ' : '') + (duration % 60) + '초/장'
    : '';
  set('sizeText', w + ' × ' + h + timing);
  $('sizeText').title = timing
    ? 'M1 Max에서 비슷한 조건으로 계산한 시간의 중앙값입니다. 대기와 모델 준비 시간은 제외합니다.'
    : '';
  const notices: string[] = [];
  if (editing && references.length) {
    const first = references[0];
    if (first.width !== w || first.height !== h)
      notices.push(
        '첫 이미지 ' + first.width + ' × ' + first.height + ' 기준입니다. 출력 크기에 맞춰 조정됩니다.',
      );
    if (composer?.plan) notices.push(composer.plan.mode==='staged'?'단계마다 직전 결과와 지정한 요소를 사용합니다.':'지정한 요소들을 한 번에 사용합니다.');
    else if (references.length > 1) notices.push('참조 ' + references.length + '장을 순서대로 사용합니다.');
    if (!composer?.enabled && references.length > 2)
      notices.push('일부 소재가 빠질 수 있습니다. 사진별로 가져올 부분을 적거나 두 장씩 편집해 보세요.');
  }
  if (Math.max(w, h) > 1024) notices.push('큰 이미지는 처리 시간이 더 걸립니다.');
  hide('sizeNotice', !notices.length);
  set('sizeNotice', notices.join(' '));
}
function setSize(w: number, h: number) {
  const edge = Math.max(w, h);
  const found = ratios.findIndex(
    ([a, b]) =>
      w === Math.round((edge * a) / Math.max(a, b) / 32) * 32 &&
      h === Math.round((edge * b) / Math.max(a, b) / 32) * 32,
  );
  if (found >= 0 && [512, 1024, 1536, 2048].includes(edge)) {
    ratio = found;
    select('res').value = String(edge);
  } else {
    select('res').value = 'custom';
    input('width').value = String(w);
    input('height').value = String(h);
  }
  dimensions();
}
let presetSize = false;
function captureSettings(): Settings {
  const width = +input('width').value, height = +input('height').value;
  if (![width, height].every(n => Number.isInteger(n) && n >= 256 && n <= 2048 && n % 32 === 0))
    throw Error('프리셋에 저장할 가로·세로 크기를 확인하세요.');
  const seed = input('seed').value ? +input('seed').value : null;
  if (!input('seed').checkValidity() || (seed !== null && seed + count - 1 > 2147483647))
    throw Error('시드와 생성 장수를 확인하세요.');
  return {
    profile: profile(), engine: engineChoice(), gpuSaver: memorySaver(), gpuMode: memoryMode(),
    textModel: textModels.length ? textChoice() : undefined,
    omniScale: +input('omniScale').value, lora: select('personal').value, loraScale: +input('loraScale').value,
    loraSha256:chosenLoRA()?.sha256,
    enhancer: override, strength: +input('strength').value, reference: referenceSize(),
    optimization: select('editSize').value as Settings['optimization'], method: editMethod(),
    restore: input('restoreSize').checked, aiRestore: input('aiRestore').checked,
    width, height, count, transparent: input('transparent').checked, seed,
    composition: composer?.preset(),
  };
}
function describeSettings(s: Settings) {
  const size = { auto: '자동 추천', fast: '512 기준', balanced: '768 기준', quality: '1024 기준',
    off: '직접 설정 ' + pixels(s.width, s.height) }[s.optimization];
  const lora = s.lora && personal.find(a => a.id === s.lora);
  return [
    modelName[s.profile] + (isOmni(s.profile) ? ' ' + s.omniScale + '%' : ''),
    s.engine === 'auto' ? '엔진 자동' : engineNames[s.engine],
    textModels.length ? '문장 ' + textLabel(s.textModel ?? 'q8') : '',
    s.lora ? (lora ? lora.name+' · '+lora.sha256.slice(0,8) : '등록 해제된 LoRA') + ' ' + s.loraScale + '%' : '',
    hasTorchModes(s.engine, s.profile) ? (s.gpuMode === 'auto' ? 'GPU 메모리 자동' : memoryNames[s.gpuMode ?? legacyMemory(s.gpuSaver)]) :
      '메모리 절약 ' + (s.gpuSaver ? '켬' : '끔'),
    '참조 ' + (s.reference === 'auto' ? '원본' : s.reference),
    s.composition ? '합성 요소 ' + s.composition.elements.length + '개' : '',
    '작업 ' + size, s.optimization !== 'off' ? methodNames[s.method] : '',
    s.optimization !== 'off' && s.method !== 'pad' && s.restore ? (s.aiRestore ? 'AI 복원' : '원본 크기 복원') : '',
    '변경 강도 ' + s.strength + '%', s.count + '장', s.transparent ? '투명 배경' : '',
    s.seed === null ? '시드 무작위' : '시드 ' + s.seed,
  ].filter(Boolean).join(' · ');
}
function applySettings(s: Settings, reset: boolean) {
  const p = profiles.find(item => item.profile === s.profile);
  if (!p?.available) throw Error('프리셋의 모델을 사용할 수 없습니다.');
  if (s.engine !== 'auto' && !p.engines?.some(e => e.id === s.engine && e.available))
    throw Error('프리셋의 이미지 엔진을 사용할 수 없습니다.');
  if (textModels.length && !textModels.some(t => t.id === (s.textModel ?? 'q8') && t.available))
    throw Error('프리셋의 문장 모델을 사용할 수 없습니다.');
  if (s.lora && !personal.some(a => a.id === s.lora && a.available))
    throw Error('프리셋의 LoRA를 찾을 수 없습니다. 등록 상태를 확인하세요.');
  if (s.loraSha256 && !personal.some(a=>a.id===s.lora && a.sha256===s.loraSha256))
    throw Error('저장할 때와 다른 LoRA 파일입니다. 확인한 뒤 프리셋을 수정하세요.');
  if ((s.gpuMode !== undefined && !Object.hasOwn(memoryNames, s.gpuMode)) ||
      !referenceChoices.includes(s.reference) || ![...select('editSize').options].some(o => o.value === s.optimization)
      || !Object.hasOwn(methodNames, s.method) || !Number.isInteger(s.count) || s.count < 1 || s.count > 4 ||
      ![s.width, s.height].every(n => Number.isInteger(n) && n >= 256 && n <= 2048 && !(n % 32)))
    throw Error('프리셋에 지원하지 않는 설정이 있습니다.');
  select('profile').value = s.profile;
  select('engine').value = s.engine;
  select('textModel').value = s.textModel ?? 'q8';
  input('gpuSaver').checked = s.gpuSaver;
  select('gpuMemoryMode').value = s.gpuMode ?? legacyMemory(s.gpuSaver);
  select('personal').value = s.lora;
  override = s.enhancer;
  for (const key of ['omniScale', 'loraScale', 'strength'] as const) input(key).value = String(s[key]);
  select('referenceSize').value = String(s.reference);
  select('editSize').value = s.optimization;
  select('editMethod').value = s.method;
  input('restoreSize').checked = s.restore;
  input('aiRestore').checked = s.aiRestore;
  input('transparent').checked = s.transparent;
  input('seed').value = String(s.seed ?? '');
  count = s.count;
  composer?.apply(s.composition);
  presetSize = !reset;
  if (reset && editing && references[0]) suggestSize(references[0]);
  else setSize(s.width, s.height);
  applyTrigger();
  form();
}
function suggestSize(first: Asset) {
  if (presetSize) return;
  const scale = Math.min(1, 2048 / Math.max(first.width, first.height));
  const side = (n: number) => Math.max(256, Math.round((n * scale) / 32) * 32);
  setSize(side(first.width), side(first.height));
}
function personalForm() {
  const a = chosenLoRA();
  hide('omniSettings', !isOmni(profile()));
  hide('personalControls', !trainingEnabled);
  hide('personalOptions', !personal.length);
  hide('loraSettings', !a);
  for (const name of ['omni', 'lora']) {
    const slider = input(name + 'Scale');
    set(name + 'Value', slider.value + '%');
    slider.setAttribute('aria-valuetext', slider.value + '%');
  }
  set('autoTrigger', a?.trigger ? a.trigger + ' 자동 적용' : a ? '호출 단어 없음' : '');
}
async function refreshPersonal(key?: string) {
  if (!trainingEnabled) return;
  const items = await api<typeof personal>('loras');
  const menu = select('personal');
  if (key === undefined && JSON.stringify(items) === JSON.stringify(personal)) return;
  const desired = key ?? menu.value;
  personal = items;
  menu.replaceChildren(new Option('적용 안 함', ''));
  for (const a of personal) {
    const opt = new Option(a.name + (a.source ? ' · 외부' : '') + (a.available ? '' : ' · 파일 확인'), a.id);
    opt.title=a.name+' · '+a.sha256;
    opt.disabled = !a.available;
    menu.add(opt);
  }
  menu.value = personal.some((a) => a.id === desired && a.available) ? desired : '';
  if (menu.value !== desired) {
    detachPrefix();
    if(desired && !key)notify('선택한 LoRA가 해제됐습니다. 실행 전 등록 상태를 확인하세요.');
  }
  personalForm();
  preview();
  if (key && menu.value !== key)
    throw Error('학습 파일을 불러올 수 없습니다. 내 LoRA에서 다른 항목을 선택하세요.');
}
async function trainingDialog(importFile = false) {
  const { openTraining } = await import('./training.js');
  modal('LoRA 학습 및 관리');
  dialog.classList.add('learning');
  await openTraining({
    importFile,
    content,
    api,
    notify,
    upload,
    makeBtn,
    stateName,
    confirmAction,
    refreshPersonal,
    current: selected?.pic.id.startsWith('asset_') ? selected.pic.id : undefined,
    apply: async (a: Personal) => {
      await refreshPersonal(a.id);
      input('loraScale').value = String(a.scale * 100);
      applyTrigger();
      dialog.close();
      form();
      notify(a.name + ' 적용' + (a.trigger ? ' · 호출 단어 ' + a.trigger : ''));
    },
  });
}

async function personalPair() {
  if (busy) return;
  const params = submitData(false);
  if (!params.lora_id) return;
  params.count = 1;
  params.seed ??= crypto.getRandomValues(new Uint32Array(1))[0] % 2147483644;
  input('seed').value = String(params.seed);
  // A reviewed prompt linked to the personal LoRA cannot be linked to the control image.
  const { lora_id, lora_scale, source_job_id, ...plain } = params;
  const omni = params.omni_scale ? modelName[params.profile!] + ' ' + percent(params.omni_scale) : '';
  const panel = el('div', '', 'loraPair');
  modal('내 LoRA 적용 전후 · 시드 ' + params.seed, true);
  content.append(panel);
  const pair: { id: string; cell: HTMLElement; message: HTMLElement; done: boolean }[] = [];
  for (const [label, settings] of [
    [omni || modelName[params.profile!], plain],
    [(omni ? omni + ' + ' : '') + '내 LoRA ' + percent(lora_scale!), params],
  ] as const) {
    const j = await api<Job>('jobs', 'POST', settings, { 'Idempotency-Key': crypto.randomUUID() });
    const cell = el('section');
    const message = el('p', '대기 중');
    cell.append(el('h2', label), message);
    panel.append(cell);
    pair.push({ id: j.id, cell, message, done: false });
  }
  async function render() {
    if (!panel.isConnected) return;
    for (const entry of pair) {
      if (entry.done) continue;
      const job = await api<Job>('jobs/' + entry.id);
      entry.message.textContent = job.error || imageProgress(job).label;
      if (!pending(job)) {
        entry.done = true;
        const pic = job.outputs[0];
        if (pic)
          entry.message.replaceWith(
            img(pic.id, '비교 결과'),
            makeBtn('결과 보기', () => {
              dialog.close();
              show({ job, pic });
              reuse().catch(notify);
            }),
          );
      }
    }
    if (panel.isConnected && pair.some((item) => !item.done))
      window.setTimeout(() => render().catch(notify), 1200);
  }
  await render();
}
function form() {
  personalForm();
  on($('generate'), !editing);
  on($('edit'), editing);
  hide('editControls', !editing);
  set('promptLabel', editing ? '편집 지시문' : '프롬프트');
  promptBox.placeholder = editing
    ? '바꾸고 싶은 부분을 설명해 주세요.'
    : '만들고 싶은 이미지를 설명해 주세요.';
  set('action', busy ? '준비 중…' : editing ? composer?.enabled ? '참조 합성 실행' : '이미지 편집' : '이미지 생성');
  composer?.summary();
  const p = profiles.find((x) => x.profile === profile());
  const textIssue = textControl();
  const engineIssue = engineControl(p) || textIssue;
  set('modelDetails', simulated ? '개발 모드' : p ? p.steps + '단계 · 지시 강도 ' + p.cfg : '');
  const note =
    p?.reason ||
    (simulated
      ? 'AI 모델을 사용하지 않습니다. 생성·편집 결과와 보완문은 테스트용입니다.'
      : p?.steps === 35
        ? '일반판 35단계를 사용합니다. 처리 시간이 길어집니다.'
        : p?.profile === 'omni-turbo-4'
          ? '빠른 시안용입니다. 인물의 특징을 유지하려면 8단계를 권합니다.'
          : '');
  hide('modelNotice', !note);
  set('modelNotice', note);
  const choice = selectedEnhancer();
  const id = engineChoice() === 'auto' ? p?.engine_id : engineChoice();
  const engine = p?.engines?.find(e => e.id === id);
  const options = engine?.enhancers ?? p?.enhancers ?? [];
  const option = options.find(x => x.id === choice);
  const unsupported = engine?.prompt_modes && !engine.prompt_modes.includes('enhance');
  const omni = isOmni(profile());
  hide('enhancerOptions', !omni);
  on(button('useHeretic'), choice === 'heretic');
  on(button('useBuiltin'), choice === 'builtin');
  button('useHeretic').disabled = !options.find(x => x.id === 'heretic')?.available;
  const issue = engineIssue || (unsupported ? '서버를 다시 시작한 뒤 새로고침하세요.' : option?.reason);
  hide('enhancerNotice', !issue);
  set(
    'enhancerNotice',
    issue ? '문장 보완을 사용할 수 없습니다. ' + (choice === 'heretic' &&
      !unsupported && options.some(o => o.id === 'builtin' && o.available) ? '기본 보완을 선택하세요. ' : '') + issue : '',
  );
  const engineLabel = engine?.id === 'pytorch' ? 'PyTorch' : 'MLX';
  set('enhanceLabel', '문장 보완' + (omni ? ' · ' + enhancerName[choice] : '') +
    (simulated || !engine ? '' : ' · ' + engineLabel));
  button('enhance').title = issue || '선택한 이미지 엔진에서 문장을 보완하고 한국어로 번역합니다.';
  button('submit').disabled = busy > 0 || !p?.available || !!engineIssue;
  button('testPair').disabled = button('submit').disabled;
  button('enhance').disabled = busy > 0 || !option?.available || !!issue;
  set('count', String(count));
  button('less').disabled = count === 1;
  button('more').disabled = count === 4;
  set('power', input('strength').value + '%');
  dimensions();
  preview();
}
function mode(edit: boolean) {
  if (edit !== editing) {
    detachPrefix();
    drafts[Number(editing)] = promptBox.value;
    editing = edit;
    promptBox.value = drafts[Number(editing)];
    applyTrigger();
  }
  form();
}
function redrawRefs() {
  composer?.sync();
  set('refCount', references.length + ' / 10');
  hide('refInfo', !references.length);
  $('refInfo').replaceChildren(...references.map(referenceInfo));
  $('refs').replaceChildren(
    ...references.map((a, i) => {
      const box = el('div');
      const remove = makeBtn('', () => {
        references.splice(i, 1);
        if (i === 0) mask = undefined;
        redrawRefs();
      });
      remove.title = i + 1 + '번 제거';
      remove.append(icon('close'));
      const number = makeBtn(String(i + 1), () => {
        if (i) composer?.enabled ? composer?.open() : move(i, 0);
      });
      function move(from: number, to: number) {
        if (composer?.enabled && (from === 0 || to === 0))
          return notify('참조 합성 설정에서 대상을 변경하세요.');
        references.splice(to, 0, ...references.splice(from, 1));
        if (from === 0 || to === 0) mask = undefined;
        redrawRefs();
      }
      number.title = i ? composer?.enabled ? '합성 대상 변경' : '첫 이미지로' : '기준 이미지';
      const thumb = img(a.id, '참조 ' + (i + 1));
      thumb.tabIndex = 0;
      thumb.setAttribute('role', 'button');
      thumb.title = pixels(a.width, a.height) + ' px · 참조 이미지 확대';
      click(thumb, () => {
        modal('참조 ' + (i + 1) + ' · ' + a.width + ' × ' + a.height, true);
        content.append(img(a.id, '참조 이미지', 'bigPicture checker'));
      });
      thumb.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          thumb.click();
        }
      };
      box.append(thumb, number, remove);
      if (i) {
        const left = makeBtn('', () => move(i, i - 1));
        left.title = '한 칸 앞으로';
        left.append(icon('arrow'));
        box.append(left);
      } else {
        remove.style.top = '2px';
        remove.style.bottom = 'auto';
        remove.style.transform = 'none';
      }
      box.draggable = true;
      box.ondragstart = (e) => e.dataTransfer?.setData('text/atelier-index', String(i));
      box.ondragover = (e) => e.preventDefault();
      box.ondrop = (e) => {
        const n = e.dataTransfer?.getData('text/atelier-index');
        if (n && references[+n]) {
          e.preventDefault();
          e.stopPropagation();
          move(+n, i);
        }
      };
      return box;
    }),
  );
  hide('drop', references.length >= 10);
  hide('maskControls', !references.length);
  hide('maskInfo', !mask);
  hide('maskClear', !mask);
  if (mask) $<HTMLImageElement>('maskMini').src = src(mask.id);
  form();
}
async function upload(blob: Blob) {
  if (blob.size > 24 * 1024 ** 2) throw Error('한 파일당 24MiB까지 가능합니다.');
  const asset = await api<Asset>('assets', 'POST', blob);
  fileSizes.set(asset, blob.size);
  return asset;
}
async function add(files: Blob[], asMask = false) {
  if (!files.length) return;
  if (busy) return notify('진행 중인 업로드가 끝나면 다시 시도해 주세요.');
  if (!asMask && references.length + files.length > 10) return notify('참조는 최대 10장입니다.');
  busy++;
  mode(true);
  try {
    for (const file of files) {
      const a = await upload(file);
      if (asMask) {
        if (a.width !== references[0]?.width || a.height !== references[0]?.height)
          throw Error('마스크 크기는 첫 이미지와 같아야 합니다.');
        mask = a;
      } else {
        references.push(a);
        if (references.length === 1) suggestSize(a);
      }
    }
  } finally {
    busy--;
    redrawRefs();
  }
}
function drawMask() {
  const first = references[0];
  modal('수정할 영역 표시', true);
  const box = el('div');
  box.id = 'maskBox';
  const canvas = el('canvas');
  canvas.width = first.width;
  canvas.height = first.height;
  box.append(img(first.id, '첫 이미지'), canvas);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  function clear() {
    ctx.fillStyle = 'black';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  clear();
  if (mask) {
    const a = img(mask.id, '');
    a.onload = () => ctx.drawImage(a, 0, 0);
  }
  const row = el('div', '', 'row');
  let tool = '칠하기';
  for (const t of ['칠하기', '원', '지우개']) {
    const b = makeBtn(
      t,
      () => {
        tool = t;
        row.querySelectorAll('button.tool').forEach((x) => on(x as HTMLElement, x === b));
      },
      'surface tool small',
    );
    on(b, t === tool);
    row.append(b);
  }
  const size = el('input');
  size.type = 'range';
  size.min = '1';
  size.max = '24';
  size.value = '6';
  size.ariaLabel = '브러시 크기';
  size.style.width = '100px';
  row.append(size, makeBtn('지우기', clear, 'text'));
  let start: number[] | undefined, last: number[], saved: ImageData | undefined;
  function paint(ev: PointerEvent) {
    if (!start) return;
    const area = canvas.getBoundingClientRect();
    const x = ((ev.clientX - area.left) * first.width) / area.width,
      y = ((ev.clientY - area.top) * first.height) / area.height;
    ctx.lineWidth = Math.max(1, (+size.value * Math.min(first.width, first.height)) / 100);
    ctx.lineCap = 'round';
    ctx.strokeStyle = tool === '지우개' ? 'black' : 'white';
    ctx.fillStyle = 'white';
    ctx.beginPath();
    if (tool === '원' && saved) {
      ctx.putImageData(saved, 0, 0);
      ctx.arc(start[0], start[1], Math.hypot(x - start[0], y - start[1]), 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.moveTo(last[0], last[1]);
      ctx.lineTo(x, y);
      ctx.stroke();
    }
    last = [x, y];
  }
  canvas.onpointerdown = (e) => {
    canvas.setPointerCapture(e.pointerId);
    const rect = canvas.getBoundingClientRect();
    start = last = [
      ((e.clientX - rect.left) * first.width) / rect.width,
      ((e.clientY - rect.top) * first.height) / rect.height,
    ];
    if (tool === '원') saved = ctx.getImageData(0, 0, first.width, first.height);
    paint(e);
  };
  canvas.onpointermove = paint;
  canvas.onpointerup = canvas.onpointercancel = () => {
    start = undefined;
    saved = undefined;
  };
  const done = makeBtn(
    '이 영역 적용',
    async () => {
      const data = ctx.getImageData(0, 0, first.width, first.height).data;
      if (!data.some((v, i) => i % 4 === 0 && v > 0)) return notify('화면에 수정할 영역을 표시해 주세요.');
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (blob) {
        await add([blob], true);
        dialog.close();
      }
    },
    'primary',
  );
  content.append(
    el('p', '밝게 칠한 부분만 수정합니다. 원은 중심에서 바깥쪽으로 끌어 주세요.'),
    box,
    row,
    done,
  );
}

let historyVersion = 0;
let locationInfo: typeof outputLocation | undefined;
let selectionEnabled = false;
let comfyGuideAvailable = false;
let picking = false;
const picked = new Set<string>();
let anchor: string | undefined;
function selectedOutput() {
  return !example && selected?.pic.kind === 'outputs' && (!picking || picked.has(selected.pic.id))
    ? selected.pic.id
    : undefined;
}
function showOutputLocation() {
  hide('outputLocation', example);
  hide('outputTools', !locationInfo);
  hide('historyUpdate', !!locationInfo);
  if (example || !locationInfo) return;
  const key = selectedOutput();
  const { directory, separator, manager } = locationInfo;
  const path = $('outputPath');
  path.textContent = key ? directory + separator : directory;
  if (key) path.append(el('span', key + '.png'));
  path.title = path.textContent;
  set('openFolderLabel', manager === '파일 관리자' ? '저장 폴더 열기' : manager + '에서 보기');
  $('openFolder').title = key ? '선택한 이미지의 저장 위치 열기' : '결과 폴더 열기';
  $('copyPath').title = key ? '파일 경로 복사' : '폴더 경로 복사';
}
function historyPictures(list: Job[]) {
  return list.flatMap((job) => job.outputs.map((pic) => ({ job, pic })));
}
async function removeHistory({
  job,
  pic,
  batch,
  rerender,
}: {
  job?: Job;
  pic?: Picture;
  batch?: Picture[];
  rerender?: () => Promise<void>;
} = {}) {
  if (batch && !batch.length) return;
  if (batch && !selectionEnabled) {
    notify('여러 장을 한 번에 삭제하려면 작업이 끝난 뒤 편집기 서버를 다시 시작하세요.');
    return;
  }
  const body = batch ? { outputs: batch.map((p) => p.id) } : undefined;
  const path =
    'history/' + (batch ? 'selection' : job ? job.id + (pic ? '/outputs/' + pic.id : '') : 'finished');
  // The dashboard can be reloaded during a long job on a pre-update server.
  const plan =
    batch || locationInfo ? await api<HistoryPreview>(path, batch ? 'POST' : 'GET', body) : undefined;
  const total = plan ? plan.files + plan.protected_files : 0;
  const confirmed = await confirmAction(
    batch
      ? '선택한 이미지 ' + batch.length + '장의 기록을 삭제할까요?'
      : pic
        ? '선택한 이미지 기록을 삭제할까요?'
        : job
          ? '이 작업의 기록을 삭제할까요?'
          : '작업 기록을 모두 삭제할까요?',
    (batch
      ? '선택한 이미지만 기록에서 지웁니다.'
      : pic
        ? '선택한 한 장만 기록에서 지웁니다.'
        : job
          ? '이 작업을 기록과 대기열 목록에서 지웁니다.'
          : '모든 페이지에서 종료된 작업' +
            (plan ? ' ' + plan.records + '건' : '') +
            '을 지웁니다. 대기·진행 중인 작업은 남습니다.') + '\n삭제한 기록은 복원할 수 없습니다.',
    total ? '기록만 삭제' : '기록 삭제',
    batch ?? (pic ? [pic] : job?.outputs),
    plan,
  );
  if (!confirmed) return;
  const files = !!plan?.files && input('deleteFiles').checked;
  const result = await api<HistoryResult>(
    path + (files ? '?delete_files=true' : ''),
    'DELETE',
    body,
    plan ? { 'If-Match': '"' + plan.revision + '"' } : {},
  );
  historyVersion++;
  const deleted = new Set(result.deleted_outputs);
  const removeSelected =
    selected?.pic.id.startsWith('asset_') &&
    (files
      ? deleted.has(selected.pic.id)
      : body
        ? body.outputs.includes(selected.pic.id)
        : !job || (selected.job.id === job.id && (!pic || selected.pic.id === pic.id)));
  const index = historyPictures(jobs).findIndex((entry) => entry.pic.id === selected?.pic.id);
  if (references.some((a) => deleted.has(a.id)) || (mask && deleted.has(mask.id))) {
    if (deleted.has(references[0]?.id) || (mask && deleted.has(mask.id))) mask = undefined;
    references = references.filter((a) => !deleted.has(a.id));
    redrawRefs();
  }
  if (batch) {
    if (files) for (const id of deleted) picked.delete(id);
    else picked.clear();
    if (!picked.size) clearPicking();
  }
  await refresh();
  if (removeSelected) {
    const pictures = historyPictures(jobs);
    show(
      pictures.find(({ pic }) => picked.has(pic.id)) ??
        pictures[Math.max(0, Math.min(index, pictures.length - 1))],
    );
  }
  await rerender?.();
  if (!files) {
    if (!dialog.open)
      notify(
        batch
          ? batch.length + '장을 기록에서 삭제했습니다.'
          : job
            ? '기록에서 삭제했습니다.'
            : '종료된 작업 기록을 삭제했습니다.',
      );
    return;
  }
  const notes = ['기록 ' + result.removed + '건, 파일 ' + result.deleted_files + '장을 삭제했습니다.'];
  if (result.protected_files) notes.push('사용 중인 ' + result.protected_files + '장은 남겼습니다.');
  if (result.failed_files)
    notes.push(result.failed_files + '장은 삭제하지 못했습니다. 파일을 확인한 뒤 다시 시도하세요.');
  notify(notes.join(' '));
}
function clearPicking() {
  picking = false;
  picked.clear();
  anchor = undefined;
}
function pickPicture(event: MouseEvent, entry: Selection) {
  const key = entry.pic.id;
  if (example || (!picking && !event.ctrlKey && !event.metaKey && !event.shiftKey)) {
    show(entry);
    return;
  }
  const items = historyPictures(jobs);
  if (!picking) {
    const current = selectedOutput();
    picking = true;
    if (current && items.some((p) => p.pic.id === current)) {
      picked.add(current);
      anchor = current;
    }
  }
  const from = items.findIndex((p) => p.pic.id === anchor);
  const to = items.findIndex((p) => p.pic.id === key);
  if (event.shiftKey && from >= 0 && to >= 0) {
    for (const p of items.slice(Math.min(from, to), Math.max(from, to) + 1)) picked.add(p.pic.id);
  } else {
    if (picked.has(key)) picked.delete(key);
    else picked.add(key);
    anchor = key;
  }
  const preview = picked.has(key) ? key : (selectedOutput() ?? [...picked].at(-1));
  if (preview && preview !== selected?.pic.id) show(items.find((p) => p.pic.id === preview));
  else gallery();
}
function gallery() {
  const items = historyPictures(example ? samples : jobs);
  const visible = new Set(items.map((item) => item.pic.id));
  if (example || !items.length) clearPicking();
  for (const key of picked) if (!visible.has(key)) picked.delete(key);
  if (anchor && !visible.has(anchor)) anchor = undefined;
  on($('examples'), example);
  on($('recent'), !example);
  hide('allJobs', example);
  hide('historyActions', example);
  showOutputLocation();
  hide('multiSelect', picking);
  hide('selectionInfo', !picking);
  hide('selectAll', !picking);
  hide('deselectAll', !picking);
  hide('clearHistory', picking);
  set('selectionCount', picked.size + '장 선택');
  button('multiSelect').disabled = !items.length;
  button('selectAll').disabled = picked.size === items.length;
  button('deselectAll').disabled = !picked.size;
  button('deletePicture').disabled = picking ? !picked.size : !selectedOutput();
  button('clearHistory').disabled = !jobs.some((j) => !pending(j));
  const grid = $('gallery');
  grid.classList.toggle('picking', picking);
  // Retain keyboard focus and horizontal scroll while toggling pictures.
  if (
    grid.children.length !== items.length ||
    items.some(({ pic }, i) => grid.children[i].getAttribute('data-id') !== pic.id)
  ) {
    grid.replaceChildren(
      ...items.map((entry) => {
        const { job, pic } = entry;
        const b = el('button', '', 'checker');
        b.dataset.id = pic.id;
        b.onclick = (e) => pickPicture(e, entry);
        const child = img(pic.id, job.request.prompt.slice(0, 64));
        b.title = child.alt;
        child.loading = 'lazy';
        b.append(child);
        return b;
      }),
    );
  }
  items.forEach(({ pic }, i) => {
    const b = grid.children[i] as HTMLButtonElement;
    const chosen = picking ? picked.has(pic.id) : pic.id === selected?.pic.id;
    on(b, chosen);
    const mark = b.querySelector('i');
    if (chosen && !mark) {
      const check = el('i');
      check.append(icon('check'));
      b.append(check);
    } else if (!chosen) mark?.remove();
  });
}
function editFacts({ request: r, metrics: m, model, stages }: Job) {
  const rows: string[][] = [];
  if (r.mode !== 'edit' || !m) return rows;
  const preview = model.engine === 'preview';
  if (m.original_width && m.original_height)
    rows.push(['원본 크기', pixels(m.original_width, m.original_height)]);
  if(stages?.length){
    stages.forEach((stage,i)=>rows.push([(i+1)+'단계 · '+stage.label,stage.used_model?
      stage.dimensions?.map(d=>pixels(d.width,d.height)).join(' / ')??'AI 편집':'그대로 붙이기']));
  } else if (m.reference_dimensions?.length) {
    rows.push(['참조 기준', '자동 · 원본 해상도']);
    m.reference_dimensions.forEach(({ width, height }, i) => {
      rows.push([r.references.length > 1 ? '모델 참조 ' + (i + 1) : '모델 참조', pixels(width, height)]);
    });
  } else if (m.reference_size) {
    const w = m.work_width ?? m.original_width, h = m.work_height ?? m.original_height;
    const size = w && h ? referencePixels(m.reference_size, w, h) : undefined;
    rows.push(['참조 기준', m.reference_size + (r.references.length > 1 ? ' · 전체' : '')]);
    if (size) rows.push([r.references.length > 1 ? '첫 참조' : '모델 참조', pixels(size.width, size.height)]);
  }
  if (!m.work_width || !m.work_height) {
    rows.push(['작업 크기', pixels(r.width, r.height)]);
    return rows;
  }
  if (r.edit_method) {
    const smaller = m.original_width && m.original_height && m.content_width && m.content_height &&
      (m.content_width < m.original_width || m.content_height < m.original_height);
    const same = m.original_width === m.content_width && m.original_height === m.content_height;
    const label = r.edit_method === 'pad' ? methodNames.pad : smaller ? '비율 유지 축소' : same ? '크기 유지'
      : r.edit_method === 'ai' && !m.upscale_sha256 ? preview ? 'AI 확대 모의 실행' : '확대 불필요'
      : methodNames[r.edit_method];
    rows.push(['원본 처리', label]);
  }
  if (m.upscale_sha256) rows.push(['AI 확대 시간', (m.upscale_s ?? 0).toFixed(2) + '초']);
  rows.push(['작업 크기', pixels(m.work_width, m.work_height)]);
  if (m.content_width && m.content_height && m.saved_width && m.saved_height) {
    if (m.content_width !== m.work_width || m.content_height !== m.work_height)
      rows.push(['여백 제거', pixels(m.content_width, m.content_height)]);
    if (m.restore_sha256) {
      rows.push(['원본 복원', 'AI 확대'], [r.count > 1 ? '복원 합계' : '복원 시간', (m.restore_s ?? 0).toFixed(2) + '초']);
    } else if (m.saved_width > m.content_width || m.saved_height > m.content_height) {
      rows.push(['원본 복원', preview && r.restore_method === 'ai' ? 'AI 복원 모의 실행' : '일반 확대']);
    } else if (m.saved_width < m.content_width || m.saved_height < m.content_height) {
      rows.push(['원본 복원', '원본 크기로 축소']);
    }
    rows.push(['저장 크기', pixels(m.saved_width, m.saved_height)]);
  }
  return rows;
}
function show(selection?: Selection) {
  selected = selection;
  for (const key of [
    'art',
    'save',
    'settings',
    'fullscreen',
    'reuse',
    'follow',
    'metadata',
    'details',
    'badge',
  ])
    hide(key, !selection);
  hide('empty', !!selection);
  hide('compare', selection?.job.request.mode !== 'edit' || !selection.job.request.references.length);
  if (selection) {
    const { job, pic } = selection;
    const r = job.request;
    $('art').style.setProperty('--ratio', String(pic.width / pic.height));
    $<HTMLImageElement>('picture').src = src(pic.id);
    const save = $<HTMLAnchorElement>('save');
    save.href = src(pic.id);
    save.download = 'atelier-' + pic.id + '.png';
    const preview = job.model.engine === 'preview';
    set(
      'badge',
      preview ? '테스트' : pic.id.startsWith('asset_') ? (r.mode === 'edit' ? '편집' : '생성') : '예시',
    );
    set('metadata', pic.width + ' × ' + pic.height + '　 PNG');
    const duration =
      pic.seconds >= 60
        ? Math.floor(pic.seconds / 60) + '분 ' + Math.floor(pic.seconds % 60) + '초'
        : pic.seconds.toFixed(1) + '초';
    const info = [
      ['모델', preview ? '개발용 미리보기' : modelName[r.profile] + (job.model.bits === 16 ? ' · BF16' : ' · Q8')],
      ...(!preview ? [['이미지 엔진', engineNames[appliedEngine(job)] + (r.engine === 'auto' ? ' · 자동' : '')]] : []),
      ...(!preview ? [['문장 모델', textLabel(appliedText(job))]] : []),
      ...(isOmni(r.profile) ? [['Omni 강도', percent(r.omni_scale ?? 1)]] : []),
      ...(r.lora_id ? [['내 LoRA', personalLabel(job)]] : []),
      ['시드', String(pic.seed)],
      ...(job.metrics?.offload ? [['GPU 메모리', [
        memoryNames[job.metrics.gpu_memory_mode ?? r.gpu_memory_mode ?? legacyMemory(r.gpu_memory_saver)],
        offloadNames[job.metrics.offload],
        job.metrics.memory_retry ? '메모리 부족으로 재시도' : '',
      ].filter(Boolean).join(' · ')]] : r.gpu_memory_saver ? [['GPU 메모리 절약', preview ? '모의 실행' : '사용']] : []),
      ...(job.metrics?.offload_bytes ? [
        ['모델 보관 RAM', (job.metrics.offload_bytes / 2 ** 30).toFixed(2) + ' GiB'],
        ...(job.metrics.offload_s !== undefined ? [['전환 시간', job.metrics.offload_s.toFixed(2) + '초']] : []),
      ] : []),
      ...editFacts(job),
      ['처리 시간', duration],
    ];
    $('facts').replaceChildren(...info.flatMap(([key, value]) => [el('dt', key), el('dd', value)]));
    set('description', job.applied_prompt || r.prompt);
    hide('warning', !pic.warning);
    set(
      'warning',
      pic.warning === 'opaque' ? '결과의 모든 픽셀이 불투명합니다.' : '투명하게 비워진 영역이 거의 없습니다.',
    );
  } else {
    $<HTMLImageElement>('picture').removeAttribute('src');
    $('save').removeAttribute('href');
    $('facts').replaceChildren();
    set('description', '');
    hide('warning', true);
  }
  gallery();
}
function big() {
  if (!selected) return;
  modal('이미지 확대', true);
  content.append(img(selected.pic.id, '확대 이미지', 'bigPicture checker'));
}

function comparisonMode(sideBySide: boolean) {
  dialog.classList.toggle('sideBySide', sideBySide);
  on(button('splitView'), !sideBySide);
  on(button('pairView'), sideBySide);
  if (!sideBySide) input('splitPosition').focus({ preventScroll: true });
}

function compare() {
  if (!selected) return;
  // Compare the exact output and inputs of this job, independent of the current draft.
  const { pic, job } = selected;
  const ids = job.request.references;
  if (job.request.mode !== 'edit' || !ids.length) return;
  modal('편집 전후 비교', true);
  dialog.classList.add('comparing');

  const frame = el('div', '', 'comparison');
  frame.style.setProperty('--ratio', String(pic.width / pic.height));
  const before = img(ids[0], '원본');
  const after = img(pic.id, '편집본');
  function panel(image: HTMLImageElement) {
    const figure = el('figure', '', 'checker');
    const caption = el('figcaption');
    caption.append(el('span', image.alt));
    figure.append(image, caption);
    return figure;
  }
  const original = panel(before);

  const range = el('input');
  range.id = 'splitPosition';
  range.type = 'range';
  range.value = '50';
  range.setAttribute('aria-label', '원본과 편집본의 경계');
  const divider = el('div', '', 'divider');
  divider.append(icon('slide'));
  const update = () => {
    const value = range.valueAsNumber;
    frame.style.setProperty('--split', value + '%');
    range.setAttribute('aria-valuetext', before.alt + ' ' + value + '%, 편집본 ' + (100 - value) + '%');
  };
  range.oninput = update;
  frame.append(original, panel(after), range, divider);

  const tools = el('div', '', 'compareTools');
  if (ids.length > 1) {
    const source = el('select', '', 'surface');
    source.setAttribute('aria-label', '비교할 참조 이미지');
    ids.forEach((_, i) => source.add(new Option(i ? '참조 ' + (i + 1) : '원본 · 참조 1')));
    source.onchange = () => {
      before.alt = source.selectedIndex ? source.value : '원본';
      original.querySelector('span')!.textContent = before.alt;
      before.src = src(ids[source.selectedIndex]);
      update();
    };
    tools.append(source);
  }
  const hint = el('span', '경계선을 끌거나 ← → 키를 누르세요.', 'tiny');
  const reset = makeBtn(
    '가운데로',
    () => {
      range.value = '50';
      update();
      range.focus({ preventScroll: true });
    },
    'flat small',
  );
  reset.prepend(icon('reset'));
  tools.append(hint, reset);
  const error = el('p', '', 'hint');
  error.hidden = true;
  const status = () => {
    const failed = [before, after].find((image) => image.complete && !image.naturalWidth);
    error.hidden = !failed;
    error.textContent = failed ? failed.alt + ' 이미지를 불러올 수 없습니다.' : '';
  };
  before.onload = after.onload = before.onerror = after.onerror = status;
  content.append(frame, tools, error);
  update();
  comparisonMode(false);
}
function koreanReference(text: string | null, edit?: HTMLTextAreaElement) {
  const panel = el('section', '', 'koreanReference');
  const heading = el('h2', '한국어 번역 · 참고용');
  const value = el('p', text || '번역을 불러오지 못했습니다. 보완문은 그대로 사용할 수 있습니다.');
  value.lang = 'ko';
  panel.append(heading, value);
  if (text && edit) {
    const before = edit.value;
    heading.setAttribute('aria-live', 'polite');
    edit.addEventListener('input', () => {
      heading.textContent = edit.value === before ? '한국어 번역 · 참고용' : '한국어 번역 · 수정 전 기준';
    });
  }
  return panel;
}
function details() {
  if (!selected) return;
  const { job, pic } = selected;
  modal('이미지 정보');
  if (job.stages?.length) content.append(makeBtn('합성 단계와 중간 결과',()=>stageDialog(job)));
  content.append(el('h2', '입력 문장'), el('p', job.request.prompt));
  if (job.enhancement) {
    content.append(
      el('h2', '문장 보완 · ' + enhancerName[job.enhancement.id] +
        (appliedEngine(job) === 'preview' ? '' : ' · ' + textLabel(appliedText(job)))),
      el('p', job.enhancement.prompt),
    );
    if (job.enhancement.translation_ko !== undefined)
      content.append(koreanReference(job.enhancement.translation_ko));
  }
  if (job.request.source_job_id) {
    const id = job.request.source_job_id;
    content.append(
      makeBtn('적용한 보완문 보기', async () => review(await api<Job>('jobs/' + id)), 'surface small'),
    );
  }
  if (job.applied_prompt !== (job.enhancement?.prompt ?? job.request.prompt))
    content.append(el('h2', '적용 문장'), el('p', job.applied_prompt));
  content.append(
    el('h2', '생성 설정'),
    el(
      'pre',
      JSON.stringify({ ...job.request, seed: pic.seed, model: job.model, metrics: job.metrics }, null, 2),
    ),
  );
}
async function loadAsset(id: string): Promise<Asset> {
  const response = await fetch(src(id));
  if (!response.ok) throw Error('원본을 열 수 없습니다.');
  const blob = await response.blob();
  if (!id.startsWith('asset_')) return upload(blob);
  const image = await createImageBitmap(blob);
  const asset: Asset = { id, width: image.width, height: image.height, bytes: blob.size, kind: 'inputs' };
  image.close();
  return asset;
}
function stageDialog(job: Job) {
  modal('합성 단계와 중간 결과');
  content.append(el('p',jobModelLabel(job)+' · '+job.request.prompt));
  for (const [i,s] of (job.stages??[]).entries()) {
    const section=el('div','','composeEntry');
    section.append(el('strong',(i+1)+'단계 · '+s.label+' · '+s.seconds.toFixed(1)+'초'));
    const row=el('div','','composeBar');
    for (const a of s.outputs.length?s.outputs:job.outputs) {
      const thumb=makeBtn('',()=>{
        modal(s.label,true);
        content.append(img(a.id,s.label,'bigPicture checker'),makeBtn('단계 목록',()=>stageDialog(job)));
      },'thumb checker');
      thumb.append(img(a.id,s.label));row.append(thumb);
    }
    const lo=s.scale?' · '+(s.model?.adapter?.name??'내 LoRA')+' '+percent(s.scale):'';
    const model=s.model ? [s.model.profile,s.model.engine].filter(Boolean).join(' · ') : 'AI 편집';
    section.append(row,el('span',(s.used_model?model:'그대로 붙이기')+lo+' · 작업 '+pixels(s.work_width,s.work_height),'tiny'));
    if(s.dimensions?.length)section.append(el('span','참조 '+s.dimensions.map(d=>pixels(d.width,d.height)).join(' / '),'tiny'));
    if(s.applied_prompt)section.append(el('p',s.applied_prompt,'tiny'));
    if(!pending(job) && s.outputs.length) section.append(makeBtn((i+2)+'단계부터 수정',()=>reuse(job,i+1)));
    content.append(section);
  }
  if(!pending(job))content.append(makeBtn('처음부터 수정',()=>reuse(job,0)));
}
async function reuse(from?: Job,step=0) {
  const job = from ?? selected?.job;
  if (!job) return;
  openSettings();
  const r = job.request;
  const refs = await Promise.all(r.references.map(loadAsset));
  const matte = r.mask ? await loadAsset(r.mask) : undefined;
  references = refs;
  composer?.reset(r.composition);
  if (composer?.plan) composer.resume(job,step);
  presetSize = false;
  mask = matte;
  editing = r.mode === 'edit';
  if (appliedEngine(job) === 'pytorch') {
    select('gpuMemoryMode').value = r.gpu_memory_mode ?? legacyMemory(r.gpu_memory_saver);
  } else input('gpuSaver').checked = !!r.gpu_memory_saver;
  input('strength').value = String(r.strength * 100);
  if (r.mode === 'edit') {
    select('referenceSize').value = String(r.reference_size ?? 'auto');
    select('editSize').value = r.edit_size ?? 'off';
    select('editMethod').value = r.edit_method ?? 'lanczos';
    input('restoreSize').checked = r.restore_size ?? true;
    input('aiRestore').checked = r.restore_method === 'ai';
  }
  input('seed').value = String(from ? r.seed : selected!.pic.seed);
  select('profile').value = r.profile;
  // Reusing a result should preserve its actual engine, including legacy MLX jobs.
  select('engine').value = simulated || appliedEngine(job) === 'preview' ? 'auto' : appliedEngine(job);
  if (textModels.length) select('textModel').value = appliedText(job);
  saverHint();
  await refreshPersonal(r.lora_id ?? '');
  input('loraScale').value = String((r.lora_scale ?? 0.8) * 100);
  input('omniScale').value = String((r.omni_scale ?? 1) * 100);
  override = undefined;
  count = step ? r.count : 1;
  promptBox.value =
    job.enhancement?.prompt ??
    (r.prompt_mode === 'enhance' && job.applied_prompt ? job.applied_prompt : r.prompt);
  autoPrefix = chosenLoRA()?.trigger ? chosenLoRA()!.trigger + ', ' : '';
  applyTrigger();
  input('transparent').checked = (r.prompt_mode === 'direct' || !!job.enhancement) && r.transparent;
  setSize(r.width, r.height);
  redrawRefs();
  promptBox.focus();
  if (from && composer?.enabled) composer?.open();
  else notify('설정을 불러왔습니다.');
}
async function follow() {
  if (!selected) return;
  openSettings();
  const a = await loadAsset(selected.pic.id);
  references = [a];
  composer?.reset();
  mask = undefined;
  count = 1;
  editing = true;
  promptBox.value = '';
  input('strength').value = '100';
  input('transparent').checked = selected.job.request.transparent;
  input('seed').value = '';
  suggestSize(a);
  redrawRefs();
  $('editControls').scrollIntoView({ block: 'nearest' });
  promptBox.focus();
}
function submitData(rewrite: boolean) {
  const composition = editing && !rewrite ? composer?.request() : undefined;
  if (!promptBox.value.trim() && !composition) {
    openSettings();
    promptBox.focus();
    throw Error('문장을 입력해 주세요.');
  }
  if (editing && !references.length) throw Error('참조 이미지를 추가해 주세요.');
  if (editing && !rewrite && planError) throw Error(planError);
  if (optimizedEdit() && !rewrite && (editMethod() === 'ai' || aiRestoreSelected()) && upscalerIssue)
    throw Error(upscalerIssue);
  if (!input('seed').checkValidity() || (!optimizedEdit() && (!input('width').checkValidity() || !input('height').checkValidity())))
    throw Error('크기와 시드 값을 확인하세요.');
  const prompt = effectivePrompt(promptBox.value.trim() || '선택한 요소를 적용하고 다른 부분은 유지하세요.');
  if (prompt.length > promptBox.maxLength) throw Error('호출 단어를 포함해 4,000자까지 입력하세요.');
  const p: Partial<Params> = {
    composition,
    ...(isOmni(profile()) ? { omni_scale: +input('omniScale').value / 100 } : {}),
    ...(chosenLoRA()
      ? {
          lora_id: select('personal').value,
          lora_scale: +input('loraScale').value / 100,
        }
      : {}),
    profile: profile(),
    ...(!simulated && profiles.some(p => p.engines?.length) ? { engine: engineChoice() } : {}),
    ...(textModels.length ? { text_model: textChoice() } : {}),
    mode: rewrite ? 'enhance' : editing ? 'edit' : 'generate',
    prompt_mode: 'direct',
    enhancer: rewrite ? selectedEnhancer() : undefined,
    source_job_id:
      !rewrite && applied && applied.value === promptBox.value && matchesInput(applied.job)
        ? applied.job.id
        : undefined,
    prompt,
    ...(hasTorchModes() ? { gpu_memory_mode: memoryMode() } : { gpu_memory_saver: memorySaver() }),
    ...(editing && !rewrite ? { reference_size: referenceSize() } : {}),
    ...(optimizedEdit()
      ? rewrite ? {} : {
          edit_size: select('editSize').value as Params['edit_size'],
          edit_method: editMethod(),
          restore_size: editMethod() === 'pad' || input('restoreSize').checked,
          ...(aiRestoreSelected() ? { restore_method: 'ai' as const } : {}),
        }
      : { width: +input('width').value, height: +input('height').value }),
    references: editing ? references.map((a) => a.id) : [],
    mask: editing && !rewrite ? mask?.id : undefined,
    strength: editing && !rewrite ? +input('strength').value / 100 : 1,
    transparent: !rewrite && input('transparent').checked,
    seed: input('seed').value ? +input('seed').value : undefined,
    count: rewrite ? 1 : count,
  };
  return p;
}
async function submit(params: Partial<Params>) {
  if (busy) return;
  busy++;
  form();
  try {
    const j = await api<Job>('jobs', 'POST', params, { 'Idempotency-Key': crypto.randomUUID() });
    if (dialog.open) dialog.close();
    watch(j);
    if (matchMedia('(max-width:740px)').matches) $('stage').scrollIntoView({ block: 'center' });
    await refresh();
  } finally {
    busy--;
    form();
  }
}
function review(j: Job) {
  modal('보완한 문장 확인');
  dialog.classList.add('review');
  const kind = j.enhancement?.id ?? 'builtin';
  const seconds = j.enhancement?.seconds ?? j.metrics?.seconds;
  const stale = () =>
    !matchesInput(j) || j.request.prompt !== effectivePrompt(promptBox.value) || selectedEnhancer() !== kind;
  const label =
    jobModelLabel(j) +
    ' · ' +
    enhancerName[kind] +
    (j.enhancement?.cache_hit
      ? ' · 이전 결과 재사용'
      : seconds != null
        ? ' · ' + seconds.toFixed(1) + '초'
        : '');
  content.append(el('span', label, 'reviewModel'));
  const missing = j.enhancement?.missing_quotes;
  if (missing?.length)
    content.append(
      el(
        'p',
        '원문의 다음 문구가 보완문에서 달라졌거나 빠졌습니다. ' +
          missing.map((s) => '“' + s + '”').join(', '),
        'hint',
      ),
    );
  if (stale())
    content.append(
      el('p', '현재 입력이나 보완 방식이 달라졌습니다. 이전 결과를 확인하거나 복사할 수 있습니다.', 'hint'),
    );
  const edit = el('textarea');
  edit.value = j.applied_prompt || '';
  edit.maxLength = 4000;
  edit.setAttribute('aria-label', '보완한 문장');
  const pair = el('div', '', 'reviewGrid');
  const original = el('div'),
    result = el('div');
  original.append(el('h2', '입력 문장'), el('p', j.request.prompt));
  result.append(el('h2', '보완한 문장'), edit);
  pair.append(original, result);
  const actions = el('div', '', 'row');
  const translation = j.enhancement?.translation_ko;
  if (translation !== undefined) {
    pair.classList.add('translated');
    pair.append(koreanReference(translation, edit));
    if (translation) actions.append(makeBtn('번역 복사', () => copy(translation), 'surface small'));
  }
  actions.append(makeBtn('보완문 복사', () => copy(edit.value), 'surface small'));
  if (!stale())
    actions.append(
      makeBtn(
        '편집기에 적용',
        () => {
          if (stale()) return notify('입력이나 보완 방식이 달라졌습니다. 다시 보완해 주세요.');
          if (!edit.value.trim() || edit.value.length > 4000) return notify('문장은 1~4000자로 입력하세요.');
          const text = effectivePrompt(edit.value);
          if (text.length > 4000) return notify('호출 단어를 포함해 4,000자까지 입력하세요.');
          promptBox.value = text;
          autoPrefix = chosenLoRA() ? chosenLoRA()!.trigger + ', ' : '';
          applied = { job: j, value: text };
          preview();
          dialog.close();
          openSettings();
          promptBox.focus();
        },
        'primary',
      ),
    );
  content.append(pair, actions);
}
function elapsedTime(j: Job) {
  const elapsed = Math.max(0, Math.floor((Date.now() - (j.started || j.created)) / 1000));
  set('elapsed', Math.floor(elapsed / 60) + '분 ' + (elapsed % 60) + '초');
}
setInterval(() => {
  if (watched) elapsedTime(watched);
}, 1000);
function imageProgress(j: Job): { label: string; value?: number; stage?: number } {
  if (j.state !== 'running')
    return { label: stateName[j.state], value: j.state === 'succeeded' ? 1 : undefined };
  const p = j.progress;
  const n = j.request.count;
  const index = p?.index ?? 0;
  const prefix = (p?.parts ? '합성 '+((p.part??0)+1)+'/'+p.parts+' · '+p.part_label+' · ' : '') +
    (n > 1 ? index + 1 + '/' + n + '장 · ' : '');
  // Milestones show completed work across the whole batch, not predicted time.
  const at = (stage: number, fraction: number, text: string) => ({
    label: prefix + text,
    value: ((p?.part??0)+(index+fraction)/n)/(p?.parts??1),
    stage,
  });
  if (p?.event === 'offloading') {
    if (p.phase === 'decode') return at(1, 0.5, '그리기 모델을 RAM에 보관 중');
    if (p.phase === 'draw') return at(0, 0, '입력 분석 완료 · 그리기 모델 준비 중');
    if (p.phase === 'idle') return { label: '분석 모델을 RAM에 보관 중' };
    return at(0, 0, '시스템 RAM과 GPU 사이에서 모델 전환 중');
  }
  if (p?.event === 'encoding') return at(0, 0, '입력 분석 중');
  if (p?.event === 'step' && p.steps) {
    const step = p.step ?? 0;
    if (!step) return at(0, 0, '첫 단계 계산 중 · 전체 ' + p.steps + '단계');
    if (step < p.steps) return at(0, (0.5 * step) / p.steps, '그리는 중 ' + step + '/' + p.steps);
    // An already running worker may not yet send individual decoder events.
    return at(1, 0.5, '이미지 변환 중');
  }
  if (p?.event === 'decoding') {
    if (!p.stage || !p.strip || !p.strips) return at(1, 0.5, '이미지 변환 중');
    // The notification arrives as the strip starts, before it has completed.
    const done = (p.strip - 1) / p.strips;
    const part = ' · ' + p.strip + '/' + p.strips + ' 구간';
    return p.stage === 'base'
      ? at(1, 0.5 + 0.1 * done, '기본 변환 중' + part)
      : at(2, 0.6 + 0.34 * done, '세부 변환 중' + part);
  }
  if (p?.event === 'finalizing') return at(3, 0.94, '이미지 마무리 중');
  if (p?.event === 'restoring') return at(3, 0.95, 'AI로 원본 해상도 복원 중');
  if (p?.event === 'saving') return at(3, 0.97, 'PNG 저장 중');
  const labels: Record<string, string> = {
    composing: '영역과 참조 준비 중',
    starting: '엔진 준비 중',
    loading: '모델 불러오는 중',
    ready: '모델 준비 완료',
    enhancing: '문장 보완 중 · ' + enhancerName[j.request.enhancer ?? 'builtin'],
    translating: '한국어로 번역 중',
    optimizing: 'GPU 메모리와 작업 크기 조정 중',
    upscaling: 'Real-ESRGAN으로 첫 이미지 확대 중',
    reloading: 'GPU 메모리 확보를 위해 이미지 엔진 다시 시작 중',
    memory_plan: 'GPU 메모리 방식 결정',
    memory_retry: 'GPU 메모리 부족 · 절약 방식으로 다시 시도 중',
  };
  return { label: prefix+(labels[p?.event || ''] || '계산 중') };
}
function progress(j: Job) {
  const { label, value, stage } = imageProgress(j);
  const strategy = j.progress?.offload && offloadNames[j.progress.offload];
  set('phase', [label, engineNames[appliedEngine(j)], strategy].filter(Boolean).join(' · '));
  elapsedTime(j);
  hide('progress', !pending(j));
  button('cancel').disabled = j.state === 'cancelling';
  const bar = $<HTMLProgressElement>('bar');
  bar.setAttribute('aria-valuetext', label);
  if (value !== undefined) bar.value = value;
  else bar.removeAttribute('value');
  hide('progressStages', stage === undefined);
  $('progressStages')
    .querySelectorAll('span')
    .forEach((node, i) => {
      node.classList.toggle('current', i === stage);
      node.classList.toggle('finished', stage !== undefined && i < stage);
    });
}
function watch(job: Job) {
  events?.close();
  watched = job;
  progress(job);
  const es = (events = new EventSource('/v1/jobs/' + job.id + '/events'));
  es.onmessage = (e) => {
    const j: Job = JSON.parse(e.data);
    watched = j;
    progress(j);
    if (pending(j)) return;
    es.close();
    watched = undefined;
    refresh()
      .then(() => {
        if (j.state === 'succeeded') {
          if (j.request.mode === 'enhance' && !j.request.locate) review(j);
          else if (j.outputs.length && !picking) {
            example = false;
            show({ job: j, pic: j.outputs[0] });
            if (j.outputs[0].warning) notify('결과의 투명도를 확인하세요.');
          }
        } else notify(j.error || stateName[j.state]);
      })
      .catch(notify);
  };
  es.onerror = () => {
    if (es.readyState === EventSource.CLOSED) {
      watched = undefined;
      hide('progress', true);
      notify('연결이 끊겼습니다. 기록에서 상태를 확인하세요.');
    }
  };
}
async function cancel(j: Job) {
  const status = await api<Job>('jobs/' + j.id + '/cancel', 'POST');
  if (watched?.id === j.id) progress(status);
  await refresh();
}
async function refresh(init = false) {
  const version = historyVersion;
  const [list, health, cap] = await Promise.all([
    api<{ jobs: Job[]; pending: string[] }>('jobs?limit=100'),
    api<{ ready: boolean; simulated: boolean; loaded: Profile | null; loaded_engine?: ImageEngine; running: string | null }>('health'),
    api<{
      profiles: Capability[];
      composition?: Composer['capabilities'];
      engines?: typeof devices;
      text_models?: typeof textModels;
      reference_size: { single: number; choices: typeof referenceChoices };
      gpu_memory_saver?: boolean;
      upscaler?: { reason: string | null };
      training?: object;
      output_location?: typeof outputLocation;
      history_selection?: boolean;
      comfy_guide?: boolean;
    }>('capabilities'),
  ]);
  if (version !== historyVersion) return;
  const signature = (items: Job[]) => items.map((j) => j.id + j.state + j.outputs.length).join();
  const changed = signature(jobs) !== signature(list.jobs);
  const previous = jobs.find((j) => j.id === selected?.job.id);
  jobs = list.jobs;
  profiles = cap.profiles;
  if (cap.composition && !composer) await setupComposer();
  if (composer) composer.capabilities = cap.composition;
  devices = cap.engines ?? [];
  textModels = cap.text_models ?? [];
  locationInfo = cap.output_location;
  selectionEnabled = !!cap.history_selection;
  comfyGuideAvailable = !!cap.comfy_guide;
  if (init) {
    referenceChoices = cap.reference_size.choices;
    for (const size of referenceChoices) {
      if (size !== 'auto') select('referenceSize').add(new Option(size + ' 기준', String(size)));
    }
  }
  upscalerIssue = cap.upscaler?.reason ?? null;
  simulated = health.simulated;
  hide('gpuSaverRow', !cap.gpu_memory_saver);
  if (init) input('gpuSaver').checked = !!cap.gpu_memory_saver;
  saverHint();
  trainingEnabled = !!cap.training;
  set('learn', health.running?.startsWith('run_') ? '학습 중 · 관리' : '학습 · 관리');
  if (trainingEnabled) await refreshPersonal(init ? '' : undefined);
  set('jobsCount', String(list.pending.length));
  set('health', simulated ? '개발 모드' : health.ready ? '로컬 연결됨' : '모델 확인 필요');
  $('health').classList.toggle('ok', health.ready);
  $('health').title = simulated
    ? '모델 없이 테스트 중입니다.'
    : health.loaded
      ? modelName[health.loaded] + ' 적재됨 · ' + engineNames[health.loaded_engine || 'mlx']
      : '작업 시 모델을 불러옵니다.';
  const first = jobs.find((j) => j.outputs.length);
  if (init) {
    if (profiles.some((p) => p.profile === 'omni-turbo-8' && p.available))
      select('profile').value = 'omni-turbo-8';
    else if (!profiles.find(p => p.profile === profile())?.available)
      select('profile').value = profiles.find(p => p.available)?.profile || 'turbo';
    // The reference encoder's pixel budget is independent of the generation canvas.
    try {
      const savedText = localStorage.getItem('atelier.textModel');
      if (savedText && textModels.some(t => t.id === savedText && t.available))
        select('textModel').value = savedText;
      const saved = localStorage.getItem('atelier.engine');
      if (!simulated && saved && profiles.find(p => p.profile === profile())?.engines?.some(e => e.id === saved))
        select('engine').value = saved;
    } catch { /* Automatic selection remains available. */ }
    samples = await api<Job[]>('examples');
    example = !first;
    const j = first || samples[0];
    show(j ? { job: j, pic: j.outputs[0] } : undefined);
    const running = jobs.find((j) => pending(j));
    if (running) watch(running);
  } else if (changed) {
    const current = jobs.find((j) => j.id === selected?.job.id);
    if (
      previous &&
      !current?.outputs.some((p) => p.id === selected?.pic.id) &&
      (current || jobs.length < 100)
    )
      show(historyPictures(jobs)[0]);
    else gallery();
  }
  for (const opt of select('profile').options)
    opt.disabled = !profiles.find((p) => p.profile === opt.value)?.available;
  form();
  if (init) {
    const { installPresets } = await import('./presets.js');
    installPresets({ capture: captureSettings, apply: applySettings, describe: describeSettings,
      modal, notify, confirm: confirmAction, button: makeBtn });
  }
}
async function jobsDialog() {
  modal('작업 대기열과 기록');
  const limit = 30;
  let offset = 0,
    stamp = '';
  const render = async () => {
    const version = historyVersion;
    const { jobs: items } = await api<{ jobs: Job[] }>('jobs?limit=' + (limit + 1) + '&offset=' + offset);
    if (version !== historyVersion) return;
    if (!dialog.open || $('title').textContent !== '작업 대기열과 기록') return;
    if (!items.length && offset) {
      offset = Math.max(0, offset - limit);
      await render();
      return;
    }
    const next = items.length > limit;
    if (next) items.pop();
    const sig = items.map((x) => x.id + x.state + x.outputs.length + JSON.stringify(x.progress)).join();
    if (sig === stamp && content.childNodes.length) return;
    stamp = sig;
    const before = content.scrollTop;
    content.replaceChildren();
    if (!items.length) content.append(el('p', '아직 등록된 작업이 없습니다.'));
    for (const j of [...items.filter(pending).reverse(), ...items.filter((j) => !pending(j))]) {
      const box = el('div', '', 'job');
      const row = el('div');
      row.append(
        el('strong', imageProgress(j).label),
        el(
          'span',
          jobModelLabel(j) +
            (j.request.enhancer ? ' · ' + enhancerName[j.request.enhancer] : '') +
            ' · ' +
            new Date(j.created).toLocaleString('ko-KR'),
          'tiny',
        ),
      );
      const btn = el('div');
      if (pending(j)) {
        btn.append(
          makeBtn(
            '진행 보기',
            () => {
              watch(j);
              dialog.close();
            },
            'surface small',
          ),
          makeBtn(
            '취소',
            async () => {
              await cancel(j);
              await render();
            },
            'surface small',
          ),
        );
      } else {
        for (const pic of j.outputs) {
          const thumb = makeBtn(
            '',
            () => {
              clearPicking();
              example = false;
              show({ job: j, pic });
              dialog.close();
            },
            'thumb checker',
          );
          thumb.append(img(pic.id, '작업 결과'));
          btn.append(thumb);
        }
        if (j.state === 'succeeded' && j.request.mode === 'enhance' && !j.request.locate)
          btn.append(makeBtn('보완문 보기', () => review(j), 'surface small'));
        btn.append(
          makeBtn(j.state === 'succeeded' ? '다시 실행' : '재시도', () => submit(j.request), 'surface small'),
          makeBtn('기록 삭제', () => removeHistory({ job: j, rerender: render }), 'small removeAction'),
        );
      }
      if (j.stages?.length) btn.append(makeBtn('합성 단계',()=>stageDialog(j),'surface small'));
      box.append(row, el('p', j.request.prompt));
      if (j.error) box.append(el('span', j.error, 'error'));
      box.append(btn);
      content.append(box);
    }
    if (offset || next) {
      const pages = el('div', '', 'row');
      if (offset)
        pages.append(
          makeBtn('이전', () => {
            offset -= limit;
            content.scrollTop = 0;
            return render();
          }),
        );
      if (next)
        pages.append(
          makeBtn('다음', () => {
            offset += limit;
            content.scrollTop = 0;
            return render();
          }),
        );
      content.append(pages);
    }
    content.scrollTop = before;
  };
  await render();
  jobTimer = window.setInterval(() => render().catch(notify), 3000);
}
async function keys() {
  modal('에이전트 API 연결');
  const base = location.origin + '/v1';
  const url = el('input');
  url.value = base;
  url.readOnly = true;
  url.ariaLabel = '기본 주소';
  const row = el('div', '', 'row');
  row.append(
    url,
    makeBtn('주소 복사', () => copy(base)),
  );
  const addresses = el('details', '', 'trainingApi apiAddresses');
  const summary = el('summary', '접속 주소 확인 중');
  const addressList = el('ol');
  addresses.append(
    summary,
    el('p', '기본 서버는 이 PC에서만 연결됩니다. 다른 주소는 별도 연결 설정이 필요한 후보입니다.', 'hint'),
    addressList,
  );
  async function loadGuide() {
    const guide = await api<ReturnType<typeof agentGuide>>('agent-guide');
    summary.textContent = '접속 확인 순서 · 주소 ' + guide.addresses.length + '개';
    addressList.replaceChildren(
      ...guide.addresses.map(({ label, url }) => {
        const entry = el('li');
        entry.append(el('span', label), el('code', url));
        return entry;
      }),
    );
    return guide.markdown;
  }
  const download = el('a', 'MD 다운로드', 'surface');
  download.prepend(icon('save'));
  download.href = '/v1/agent-guide?download';
  download.download = 'Atelier-API-Guide.ko.md';
  download.title = '접속 주소와 전체 API 가이드 저장 · 토큰 제외';
  const spec = el('a', 'OpenAPI 명세 다운로드');
  spec.download = 'openapi.json';
  spec.href = '/openapi.json';
  const guide = el('a', '한국어 API 사용법');
  guide.href = '/api-guide.md';
  guide.target = '_blank';
  guide.rel = 'noopener';
  const links = el('div', '', 'row');
  links.append(guide, spec);
  const training = el('details', '', 'trainingApi');
  const paths = [
    'GET  /v1/training',
    'POST /v1/assets',
    'POST /v1/training/datasets',
    'POST /v1/training/runs',
    'GET  /v1/training/runs/{id}/events',
    'POST /v1/training/runs/{id}/cancel',
    'POST /v1/training/runs/{id}/resume',
    'GET  /v1/training/runs/{id}/checkpoints',
    'DELETE /v1/training/runs/{id}',
    'POST /v1/loras',
    'GET  /v1/loras/{id}/file',
    'POST /v1/loras/{id}/unregister',
    'POST /v1/loras/{id}/register',
    'DELETE /v1/loras/{id}',
  ];
  training.append(
    el('summary', 'LoRA 학습 · 관리 API'),
    el(
      'p',
      '같은 토큰으로 학습 현황을 확인하고 자료 등록부터 결과 다운로드까지 진행할 수 있습니다. 사용법 6절에서 예시를 확인하세요.',
    ),
    el('pre', paths.join('\n')),
    makeBtn('학습 현황 주소 복사', () => copy(base + '/training'), 'text'),
  );
  const name = el('input');
  name.type = 'text';
  name.placeholder = '에이전트 이름';
  name.maxLength = 50;
  name.ariaLabel = '에이전트 이름';
  const issue = el('div', '', 'row');
  const field = el('input', '', 'apiSecret');
  field.type = 'password';
  field.autocomplete = 'off';
  field.spellcheck = false;
  field.placeholder = '또는 기존 토큰 붙여넣기';
  field.ariaLabel = '액세스 토큰';
  const status = el('p', '', 'hint apiStatus');
  status.role = 'status';
  const reveal = makeBtn(
    '보기',
    () => {
      field.type = field.type === 'password' ? 'text' : 'password';
      reveal.textContent = field.type === 'password' ? '보기' : '숨기기';
    },
    'text',
  );
  const copyToken = makeBtn('토큰 복사', () => share(false), 'text');
  const copyGuide = makeBtn('가이드 + 토큰 복사', () => share(true), 'primary');
  copyGuide.prepend(icon('copy'));
  const secret = el('div', '', 'row apiToken');
  secret.append(field, reveal, copyToken);
  const actions = el('div', '', 'row apiActions');
  actions.append(copyGuide, download);
  let freshId: string | undefined;
  let copying = false;
  function controls() {
    reveal.disabled = !field.value;
    copyGuide.disabled = copyToken.disabled = copying || !field.value.trim();
    generate.disabled = copying || !name.value.trim();
  }
  function selectToken(value: string, key?: string) {
    freshId = key;
    field.type = 'password';
    reveal.textContent = '보기';
    field.value = value;
    status.textContent = key
      ? '발급했습니다. 창을 닫으면 이 토큰을 다시 볼 수 없습니다.'
      : '새 토큰을 발급하거나 보관한 토큰을 입력하세요.';
    controls();
  }
  async function share(includeGuide: boolean) {
    const token = field.value.trim();
    if (!/^atl_[A-Za-z0-9_-]{43}$/.test(token)) {
      status.textContent = '발급받은 토큰 원문을 확인하세요.';
      return;
    }
    copying = true;
    controls();
    status.textContent = '토큰 확인 중…';
    try {
      // Check even a pasted or previously issued token without the dashboard cookie.
      const check = await fetch('/v1/health', {
        credentials: 'omit',
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + token },
      });
      if (check.status === 401) throw Error('토큰이 유효하지 않습니다. 발급 또는 폐기 상태를 확인하세요.');
      if (!check.ok) throw Error('서버에서 토큰을 확인할 수 없습니다. 잠시 뒤 다시 시도하세요.');
      const text = includeGuide
        ? [
            '> **발급된 액세스 토큰 포함** · 서버를 확인한 뒤 Bearer 뒤의 값만 ATELIER_TOKEN으로 사용하세요.',
            '> 답변이나 로그에 토큰을 표시하지 마세요.',
            '',
            '```text',
            'Authorization: Bearer ' + token,
            '```',
            '',
            await loadGuide(),
          ].join('\n')
        : token;
      if (!field.isConnected || token !== field.value.trim()) return;
      await navigator.clipboard.writeText(text);
      status.textContent = includeGuide
        ? '접속 주소, API 가이드와 토큰을 복사했습니다.'
        : '토큰을 복사했습니다.';
    } catch (error) {
      status.textContent =
        error instanceof DOMException || !navigator.clipboard
          ? '클립보드 접근을 허용한 뒤 다시 시도하세요.'
          : error instanceof Error
            ? error.message
            : '복사하지 못했습니다.';
    } finally {
      copying = false;
      controls();
    }
  }
  const generate = makeBtn('토큰 발급', async () => {
    generate.disabled = true;
    try {
      const key = await api<{ id: string; token: string }>('tokens', 'POST', { name: name.value });
      name.value = '';
      selectToken(key.token, key.id);
      await list();
    } finally {
      controls();
    }
  });
  name.oninput = controls;
  field.oninput = () => {
    freshId = undefined;
    status.textContent = '복사할 때 이 서버에서 발급한 토큰인지 확인합니다.';
    controls();
  };
  issue.append(name, generate);
  selectToken('');
  const issued = el('div');
  async function list() {
    const items = await api<AgentKey[]>('tokens');
    issued.replaceChildren(
      ...items.map((key) => {
        const item = el('div', '', 'row');
        item.append(
          el('span', key.name),
          el('span', new Date(key.created).toLocaleDateString('ko-KR'), 'tiny'),
          makeBtn(
            '폐기',
            async () => {
              if (!confirm('이 토큰을 폐기할까요?')) return;
              await api('tokens/' + key.id, 'DELETE');
              if (key.id === freshId || !freshId) selectToken('');
              await list();
            },
            'text',
          ),
        );
        return item;
      }),
    );
  }
  const panel = el('div', '', 'apiGuide');
  const comfy = el('details', '', 'trainingApi');
  const comfyGuide = el('a', 'ComfyUI 연결 안내 다운로드');
  comfyGuide.href = '/COMFYUI-API.ko.md';
  comfyGuide.download = 'Atelier-ComfyUI.ko.md';
  const comfyAddresses = el('div', '', 'row apiActions');
  const direct = 'http://127.0.0.1:8000';
  const socket = 'ws://127.0.0.1:8000/ws';
  comfyAddresses.append(
    makeBtn('갤러리 주소 복사', () => copy('/comfy')),
    makeBtn('직접 연결 주소 복사', () => copy(direct), 'text'),
    makeBtn('WebSocket 주소 복사', () => copy(socket), 'text'),
  );
  comfy.append(
    el('summary', 'ComfyUI 호환 API · 포즈 갤러리'),
    el(
      'p',
      simulated
        ? '개발 모드에서는 npm run comfy -- --dev 를 실행하세요.'
        : '편집기를 시작할 때마다 Windows-ComfyUI.cmd 또는 npm run comfy를 따로 실행하세요.',
    ),
    el(
      'p',
      '갤러리 설정에서 로컬 ComfyUI를 선택하세요. 주소는 /comfy, 포트는 8000입니다. 3738은 편집기 전용입니다.',
    ),
    el(
      'p',
      '로컬 연결에도 API 키가 필요합니다. 위의 토큰 복사 버튼으로 복사한 값을 갤러리의 API 키에 붙여넣고 설정을 저장하세요.',
    ),
    el(
      'p',
      '갤러리는 작업 진행과 완료 알림을 자동으로 받습니다. 별도 WebSocket 설정은 필요 없습니다.',
    ),
    el('pre', direct + '\n' + socket + '?clientId=클라이언트ID'),
    comfyAddresses,
    el(
      'p',
      '갤러리의 2장·3장 프리셋을 지원합니다. 실제 모델은 Qwen Image 2.1이며 2509는 Turbo, 2.1은 일반판으로 처리합니다.',
      'hint',
    ),
  );
  if (comfyGuideAvailable) comfy.append(comfyGuide);
  panel.append(
    el('h2', '에이전트용 API 가이드'),
    issue,
    secret,
    status,
    actions,
    el(
      'p',
      '복사본에는 토큰과 접속 주소가 포함됩니다. MD 파일에는 토큰이 없습니다. 신뢰하는 에이전트에만 전달하세요.',
      'hint',
    ),
  );
  content.append(
    panel,
    el('h2', '접속 주소'),
    row,
    addresses,
    el('pre', 'Authorization: Bearer $ATELIER_TOKEN\nGET /v1/capabilities\nPOST /v1/jobs'),
    comfy,
    training,
    links,
    el('h2', '발급된 토큰'),
    el(
      'p',
      '토큰으로 이미지와 학습 자료 조회, 작업 실행·취소, 기록과 저장본 삭제, LoRA 다운로드·등록 해제, 결과 이미지와 LoRA 파일 영구 삭제가 가능합니다.',
      'hint',
    ),
    issued,
  );
  await Promise.all([list(), loadGuide()]);
}

decorate();
setupLayout();
bind('decline', () => confirmation.close());
bind('accept', () => confirmation.close('confirmed'));
for (const [i, [a, b]] of ratios.entries()) {
  const c = makeBtn(
    a + ':' + b,
    () => {
      ratio = i;
      if (select('res').value === 'custom') select('res').value = '1024';
      dimensions();
    },
    '',
  );
  const shape = el('i');
  shape.style.setProperty('--w', Math.round((15 * a) / Math.max(a, b)) + 'px');
  shape.style.setProperty('--h', Math.round((15 * b) / Math.max(a, b)) + 'px');
  c.prepend(shape);
  $('ratios').append(c);
}
let suggestion = 0;
bind('generate', () => mode(false));
bind('edit', () => mode(true));
bind('submit', () => submit(submitData(false)));
bind('compose',()=>composer?.open());
bind('composeOff',()=>{composer?.reset();form();});
bind('enhance', () => submit(submitData(true)));
bind('less', () => {
  count = Math.max(1, count - 1);
  form();
});
bind('more', () => {
  count = Math.min(4, count + 1);
  form();
});
bind('random', () => {
  input('seed').value = '';
  input('seed').focus();
});
bind('suggest', () => {
  const list = editing
    ? [
        '사진의 색감과 구도를 유지하고 시간을 해질 무렵으로 바꿔 줘.',
        '배경에 따스한 조명과 작은 꽃들을 추가해 줘.',
      ]
    : [
        '정면에서 본 꽃집, 초록색 차양과 분홍 튤립. 가게 위 크림색 간판에 한글로 “봄날”이라고 적혀 있다. 늦은 오후의 필름 사진.',
        '은빛 달이 뜬 푸른 숲속의 음악 축제 포스터. 상단에 “여름밤”이라는 한글 제목. 두 가지 색의 실크스크린 판화.',
        '꽃이 핀 연못 위로 헤엄치는 붉고 흰 비단잉어 한 마리. 잔잔한 물결과 황금빛 햇살, 섬세한 과슈 그림.',
      ];
  promptBox.value = list[suggestion++ % list.length];
  applyTrigger();
  preview();
  promptBox.focus();
});
bind('drop', () => input('file').click());
bind('brush', drawMask);
bind('maskUpload', () => input('maskFile').click());
bind('maskClear', () => {
  mask = undefined;
  redrawRefs();
});
bind('removeBg', () => {
  input('transparent').checked = true;
  promptBox.value =
    'Remove the background completely. Keep the foreground subject with clean edges and preserve its colors and details.';
  applyTrigger();
  preview();
});
for (const key of ['file', 'maskFile'])
  input(key).onchange = () => {
    const files = Array.from(input(key).files || []);
    input(key).value = '';
    add(files, key === 'maskFile').catch(notify);
  };
document.ondragover = (e) => {
  if (e.dataTransfer?.types.includes('Files')) {
    e.preventDefault();
    $('drop').classList.add('drag');
  }
};
document.ondragleave = () => $('drop').classList.remove('drag');
document.ondrop = (e) => {
  e.preventDefault();
  $('drop').classList.remove('drag');
  if (!dialog.open && !confirmation.open) add(Array.from(e.dataTransfer?.files || [])).catch(notify);
};
document.onpaste = (e) => {
  const files = Array.from(e.clipboardData?.files || []);
  if (!dialog.open && !confirmation.open && files.length) {
    e.preventDefault();
    add(files).catch(notify);
  }
};
if (/Mac|iPhone|iPad/.test(navigator.platform)) set('shortcut', '⌘ ↵');
document.onkeydown = (e) => {
  if (picking && !dialog.open && !confirmation.open) {
    if (e.key === 'Escape') {
      e.preventDefault();
      button('exitSelection').click();
      return;
    }
    if (
      (e.metaKey || e.ctrlKey) &&
      e.key.toLowerCase() === 'a' &&
      $('historyPanel').contains(document.activeElement)
    ) {
      e.preventDefault();
      button('selectAll').click();
      return;
    }
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !dialog.open && !confirmation.open) {
    e.preventDefault();
    button('submit').click();
  }
};
select('profile').onchange = () => {
  override = undefined;
  applyTrigger();
  form();
};
select('textModel').onchange = () => {
  try { localStorage.setItem('atelier.textModel', textChoice()); }
  catch { /* Use the current selection for this page. */ }
  applied = undefined;
  form();
};
select('engine').onchange = () => {
  try { localStorage.setItem('atelier.engine', engineChoice()); }
  catch { /* Keep the selection for this page. */ }
  form();
};
bind('useHeretic', () => {
  override = 'heretic';
  form();
});
bind('useBuiltin', () => {
  override = 'builtin';
  form();
});
select('res').onchange = dimensions;
select('referenceSize').onchange = dimensions;
select('gpuMemoryMode').onchange = input('gpuSaver').onchange = () => {
  saverHint();
  dimensions();
};
select('editSize').onchange = dimensions;
select('editMethod').onchange = dimensions;
input('restoreSize').onchange = dimensions;
input('aiRestore').onchange = dimensions;
bind('retryPlan', () => {
  if (references[0]) editPlans.delete(references[0]);
  dimensions();
});
for (const key of ['width', 'height']) input(key).oninput = dimensions;
input('transparent').onchange = preview;
input('strength').oninput = form;
promptBox.oninput = preview;
bind('compare', compare);
bind('splitView', () => comparisonMode(false));
bind('pairView', () => comparisonMode(true));
bind('fullscreen', big);
bind('art', big);
bind('reuse', reuse);
bind('follow', follow);
bind('copy', () => copy($('description').textContent || ''));
bind('detailsMore', details);
bind('description', details);
bind('settings', () => {
  if (!selected) return;
  const link = el('a');
  link.download = selected.pic.id + '.json';
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(selected.job, null, 2)], { type: 'application/json' }),
  );
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
});
bind('examples', () => {
  example = true;
  gallery();
});
bind('recent', () => {
  example = false;
  if (!selected?.pic.id.startsWith('asset_')) show(historyPictures(jobs)[0]);
  else gallery();
});
bind('multiSelect', () => {
  picking = true;
  gallery();
  button('selectAll').focus({ preventScroll: true });
});
bind('selectAll', () => {
  for (const { pic } of historyPictures(jobs)) picked.add(pic.id);
  gallery();
});
bind('deselectAll', () => {
  picked.clear();
  anchor = undefined;
  gallery();
});
bind('exitSelection', () => {
  clearPicking();
  gallery();
  button('multiSelect').focus({ preventScroll: true });
});
bind('deletePicture', () => {
  if (example) return;
  if (!picking) return selected && removeHistory(selected);
  const batch = historyPictures(jobs)
    .filter(({ pic }) => picked.has(pic.id))
    .map(({ pic }) => pic);
  return removeHistory({ batch });
});
bind('clearHistory', () => !picking && !example && removeHistory());
bind('copyPath', () => copy($('outputPath').textContent!));
bind('openFolder', async () => {
  const open = button('openFolder');
  open.disabled = true;
  try {
    await api('output-folder/open', 'POST', { asset_id: selectedOutput() });
  } finally {
    open.disabled = false;
  }
});
bind('queue', jobsDialog);
bind('learn', trainingDialog);
bind('importLora', () => trainingDialog(true));
bind('testPair', personalPair);
select('personal').onchange = () => {
  input('loraScale').value = '80';
  applyTrigger();
  personalForm();
  preview();
};
input('loraScale').oninput = personalForm;
input('omniScale').oninput = personalForm;
bind('allJobs', jobsDialog);
bind('cancel', () => watched && cancel(watched));
bind('api', keys);
bind('dismiss', () => dialog.close());
dialog.onclose = () => {
  dialog.classList.remove('learning');
  clearInterval(jobTimer);
  content.replaceChildren();
};
dialog.onclick = (e) => {
  if (e.target === dialog && e.clientX < dialog.getBoundingClientRect().left) dialog.close();
};
refresh(true).catch(notify);
setInterval(() => {
  if (!document.hidden)
    refresh().catch(() => {
      $('health').classList.remove('ok');
      set('health', '연결 확인 필요');
    });
}, 6000);
