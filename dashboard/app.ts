import { decorate, icon } from './icons.js';
import type { Asset, Job, Params, Profile, Enhancer } from '../server/store.js';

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
type Capability = {
  profile: Profile;
  steps: number;
  cfg: number;
  available: boolean;
  reason: string;
  tested: Measurement[];
  default_enhancer: Enhancer;
  enhancers: { id: Enhancer; available: boolean; reason: string | null }[];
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
const dialog = $<HTMLDialogElement>('dialog'),
  content = $('content');
const modelName = { turbo: 'Turbo', base: '일반판', omni: 'Omni v0.1' };
const enhancerName = { builtin: '기본', heretic: 'Heretic' };
let override: Enhancer | undefined;
let singleReference = 1024;
let applied: { job: Job; value: string } | undefined;
function selectedEnhancer(): Enhancer {
  const current = profiles.find((p) => p.profile === profile());
  return (profile() === 'omni' && override) || current?.default_enhancer || 'builtin';
}
function matchesInput(job: Job) {
  const r = job.request;
  return (
    r.profile === profile() &&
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
  clearInterval(jobTimer);
  set('title', title);
  content.replaceChildren();
  dialog.classList.toggle('large', large);
  dialog.classList.remove('review');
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
  if (applied && (text !== applied.value || !matchesInput(applied.job))) applied = undefined;
  set('length', text.length + ' / 4000');
  hide('applied', !input('transparent').checked);
  set(
    'actual',
    'This is an RGBA image with transparency. ' +
      text +
      ' The image has alpha channel and the background is transparent.',
  );
}
function dimensions() {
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
              m.ref_size === (references.length === 1 ? singleReference : 512) &&
              input('strength').value === '100')),
      )
      .map((x) => x.seconds)
      .sort((a, b) => a - b) || [];
  const mid = Math.floor(times.length / 2);
  const duration = times.length
    ? Math.round((times[mid] + times[Math.floor((times.length - 1) / 2)]) / 2)
    : 0;
  const timing = duration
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
    if (references.length > 1) notices.push('참조 ' + references.length + '장을 순서대로 사용합니다.');
    if (references.length > 2)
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
function suggestSize(first: Asset) {
  const scale = Math.min(1, 2048 / Math.max(first.width, first.height));
  const side = (n: number) => Math.max(256, Math.round((n * scale) / 32) * 32);
  setSize(side(first.width), side(first.height));
}
function form() {
  on($('generate'), !editing);
  on($('edit'), editing);
  hide('editControls', !editing);
  set('promptLabel', editing ? '편집 지시문' : '프롬프트');
  promptBox.placeholder = editing
    ? '바꾸고 싶은 부분을 설명해 주세요.'
    : '만들고 싶은 이미지를 설명해 주세요.';
  set('action', busy ? '준비 중…' : editing ? '이미지 편집' : '이미지 생성');
  const p = profiles.find((x) => x.profile === profile());
  set('modelDetails', simulated ? '개발 모드' : p ? p.steps + '단계 · 지시 강도 ' + p.cfg : '');
  const note =
    p?.reason ||
    (simulated
      ? 'AI 모델을 사용하지 않습니다. 생성·편집 결과와 보완문은 테스트용입니다.'
      : p && p.profile !== 'turbo'
        ? '일반판 35단계를 사용합니다. 처리 시간이 길어집니다.'
        : '');
  hide('modelNotice', !note);
  set('modelNotice', note);
  const choice = selectedEnhancer();
  const option = p?.enhancers.find((x) => x.id === choice);
  const omni = profile() === 'omni';
  hide('enhancerOptions', !omni);
  on(button('useHeretic'), choice === 'heretic');
  on(button('useBuiltin'), choice === 'builtin');
  button('useHeretic').disabled = !p?.enhancers.find((x) => x.id === 'heretic')?.available;
  const issue = p?.available && omni ? option?.reason : null;
  hide('enhancerNotice', !issue);
  set(
    'enhancerNotice',
    issue ? 'Heretic을 쓸 수 없습니다. 기본 보완이나 원문 실행을 선택하세요. ' + issue : '',
  );
  set('enhanceLabel', '문장 보완' + (omni ? ' · ' + enhancerName[choice] : ''));
  button('submit').disabled = busy > 0 || !p?.available;
  button('enhance').disabled = button('submit').disabled || !option?.available;
  set('count', String(count));
  button('less').disabled = count === 1;
  button('more').disabled = count === 4;
  set('power', input('strength').value + '%');
  dimensions();
  preview();
}
function mode(edit: boolean) {
  if (edit !== editing) {
    drafts[Number(editing)] = promptBox.value;
    editing = edit;
    promptBox.value = drafts[Number(editing)];
  }
  form();
}
function redrawRefs() {
  set('refCount', references.length + ' / 10');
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
        if (i) move(i, 0);
      });
      function move(from: number, to: number) {
        references.splice(to, 0, ...references.splice(from, 1));
        if (from === 0 || to === 0) mask = undefined;
        redrawRefs();
      }
      number.title = i ? '첫 이미지로' : '기준 이미지';
      const thumb = img(a.id, '참조 ' + (i + 1));
      thumb.tabIndex = 0;
      thumb.setAttribute('role', 'button');
      thumb.title = '참조 이미지 확대';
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
  return api<Asset>('assets', 'POST', blob);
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

function gallery() {
  on($('examples'), example);
  on($('recent'), !example);
  hide('allJobs', example);
  $('gallery').replaceChildren(
    ...(example ? samples : jobs).flatMap((job) =>
      job.outputs.map((pic) => {
        const b = makeBtn('', () => show({ job, pic }), 'checker');
        const child = img(pic.id, job.request.prompt.slice(0, 64));
        b.title = child.alt;
        child.loading = 'lazy';
        b.append(child);
        const chosen = pic.id === selected?.pic.id;
        on(b, chosen);
        if (chosen) {
          const mark = el('i');
          mark.append(icon('check'));
          b.append(mark);
        }
        return b;
      }),
    ),
  );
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
  hide('compare', !selection?.job.request.references.length);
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
      ['모델', preview ? '개발용 미리보기' : modelName[r.profile] + ' · Q8'],
      ['시드', String(pic.seed)],
      ['처리 시간', duration],
    ];
    $('facts').replaceChildren(...info.flatMap(([key, value]) => [el('dt', key), el('dd', value)]));
    set('description', job.applied_prompt || r.prompt);
    hide('warning', !pic.warning);
    set(
      'warning',
      pic.warning === 'opaque' ? '결과의 모든 픽셀이 불투명합니다.' : '투명하게 비워진 영역이 거의 없습니다.',
    );
  }
  gallery();
}
function big(compare = false) {
  if (!selected) return;
  const { pic, job } = selected;
  modal(compare ? '편집 전후 비교' : '이미지 확대', true);
  if (compare) {
    const pair = el('div', '', 'pair');
    for (const [id, name] of [
      [job.request.references[0], '첫 참조'],
      [pic.id, '결과'],
    ]) {
      const box = el('div');
      box.append(el('strong', name), img(id, name, 'checker'));
      pair.append(box);
    }
    content.append(pair);
  } else content.append(img(pic.id, '확대 이미지', 'bigPicture checker'));
}
function details() {
  if (!selected) return;
  const { job, pic } = selected;
  modal('이미지 정보');
  content.append(el('h2', '입력 문장'), el('p', job.request.prompt));
  if (job.enhancement) {
    content.append(
      el('h2', '문장 보완 · ' + enhancerName[job.enhancement.id]),
      el('p', job.enhancement.prompt),
    );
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
async function reuse() {
  if (!selected) return;
  const { job, pic } = selected,
    r = job.request;
  const refs = await Promise.all(r.references.map(loadAsset));
  const matte = r.mask ? await loadAsset(r.mask) : undefined;
  references = refs;
  mask = matte;
  editing = r.mode === 'edit';
  input('strength').value = String(r.strength * 100);
  input('seed').value = String(pic.seed);
  select('profile').value = r.profile;
  override = undefined;
  count = 1;
  promptBox.value =
    job.enhancement?.prompt ??
    (r.prompt_mode === 'enhance' && job.applied_prompt ? job.applied_prompt : r.prompt);
  input('transparent').checked = (r.prompt_mode === 'direct' || !!job.enhancement) && r.transparent;
  setSize(r.width, r.height);
  redrawRefs();
  promptBox.focus();
  notify('설정을 불러왔습니다.');
}
async function follow() {
  if (!selected) return;
  const a = await loadAsset(selected.pic.id);
  references = [a];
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
  if (!promptBox.value.trim()) {
    promptBox.focus();
    throw Error('문장을 입력해 주세요.');
  }
  if (editing && !references.length) throw Error('참조 이미지를 추가해 주세요.');
  if (!input('seed').checkValidity() || !input('width').checkValidity() || !input('height').checkValidity())
    throw Error('크기와 시드 값을 확인하세요.');
  const p: Partial<Params> = {
    profile: profile(),
    mode: rewrite ? 'enhance' : editing ? 'edit' : 'generate',
    prompt_mode: 'direct',
    enhancer: rewrite ? selectedEnhancer() : undefined,
    source_job_id:
      !rewrite && applied && applied.value === promptBox.value && matchesInput(applied.job)
        ? applied.job.id
        : undefined,
    prompt: promptBox.value,
    width: +input('width').value,
    height: +input('height').value,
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
  const stale = () => !matchesInput(j) || j.request.prompt !== promptBox.value || selectedEnhancer() !== kind;
  const label =
    modelName[j.request.profile] +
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
  actions.append(makeBtn('보완문 복사', () => copy(edit.value), 'surface small'));
  if (!stale())
    actions.append(
      makeBtn(
        '편집기에 적용',
        () => {
          if (stale()) return notify('입력이나 보완 방식이 달라졌습니다. 다시 보완해 주세요.');
          if (!edit.value.trim() || edit.value.length > 4000) return notify('문장은 1~4000자로 입력하세요.');
          promptBox.value = edit.value;
          applied = { job: j, value: edit.value };
          preview();
          dialog.close();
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
function progress(j: Job) {
  const p = j.progress;
  const labels: Record<string, string> = {
    starting: '엔진 준비 중',
    loading: '모델 불러오는 중',
    ready: '모델 준비 완료',
    encoding: '입력 분석 중',
    enhancing: '문장 보완 중 · ' + enhancerName[j.request.enhancer ?? 'builtin'],
    saving: 'PNG 저장 중',
  };
  const n = j.request.count;
  const prefix = n > 1 ? (p?.index || 0) + 1 + '/' + n + '장 · ' : '';
  const step = p?.step || 0,
    total = p?.steps || 0;
  const phase =
    j.state === 'running'
      ? prefix + (total ? '그리는 중 ' + step + ' / ' + total : labels[p?.event || ''] || '계산 중')
      : stateName[j.state];
  set('phase', phase);
  elapsedTime(j);
  hide('progress', !pending(j));
  button('cancel').disabled = j.state === 'cancelling';
  const bar = $<HTMLProgressElement>('bar');
  if (total) bar.value = ((p?.index || 0) + step / total) / n;
  else bar.removeAttribute('value');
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
          if (j.request.mode === 'enhance') review(j);
          else {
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
  const [list, health, cap] = await Promise.all([
    api<{ jobs: Job[]; pending: string[] }>('jobs?limit=100'),
    api<{ ready: boolean; simulated: boolean; loaded: Profile | null }>('health'),
    api<{ profiles: Capability[]; reference_size: { single: number } }>('capabilities'),
  ]);
  const changed = jobs.map((j) => j.id + j.state).join() !== list.jobs.map((j) => j.id + j.state).join();
  jobs = list.jobs;
  profiles = cap.profiles;
  singleReference = cap.reference_size.single;
  simulated = health.simulated;
  set('jobsCount', String(list.pending.length));
  set('health', simulated ? '개발 모드' : health.ready ? '로컬 연결됨' : '모델 확인 필요');
  $('health').classList.toggle('ok', health.ready);
  $('health').title = simulated
    ? '모델 없이 테스트 중입니다.'
    : health.loaded
      ? modelName[health.loaded] + ' 적재됨'
      : '작업 시 모델을 불러옵니다.';
  const first = jobs.find((j) => j.outputs.length);
  if (init) {
    if (singleReference === 512) select('res').value = '512';
    samples = await api<Job[]>('examples');
    example = !first;
    const j = first || samples[0];
    show(j ? { job: j, pic: j.outputs[0] } : undefined);
    const running = jobs.find((j) => pending(j));
    if (running) watch(running);
  } else if (changed) gallery();
  for (const opt of select('profile').options)
    opt.disabled = !profiles.find((p) => p.profile === opt.value)?.available;
  form();
}
async function jobsDialog() {
  modal('작업 대기열과 기록');
  const limit = 30;
  let offset = 0,
    stamp = '';
  const render = async () => {
    const { jobs: items } = await api<{ jobs: Job[] }>('jobs?limit=' + (limit + 1) + '&offset=' + offset);
    if (!dialog.open || $('title').textContent !== '작업 대기열과 기록') return;
    const next = items.length > limit;
    if (next) items.pop();
    const sig = items.map((x) => x.id + x.state + JSON.stringify(x.progress)).join();
    if (sig === stamp && content.childNodes.length) return;
    stamp = sig;
    const before = content.scrollTop;
    content.replaceChildren();
    if (!items.length) content.append(el('p', '아직 등록된 작업이 없습니다.'));
    for (const j of [...items.filter(pending).reverse(), ...items.filter((j) => !pending(j))]) {
      const box = el('div', '', 'job');
      const row = el('div');
      row.append(
        el(
          'strong',
          stateName[j.state] +
            (j.progress?.step && pending(j) ? ' ' + j.progress.step + '/' + j.progress.steps : ''),
        ),
        el(
          'span',
          modelName[j.request.profile] +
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
              example = false;
              show({ job: j, pic });
              dialog.close();
            },
            'thumb checker',
          );
          thumb.append(img(pic.id, '작업 결과'));
          btn.append(thumb);
        }
        if (j.state === 'succeeded' && j.request.mode === 'enhance')
          btn.append(makeBtn('보완문 보기', () => review(j), 'surface small'));
        btn.append(
          makeBtn(j.state === 'succeeded' ? '다시 실행' : '재시도', () => submit(j.request), 'surface small'),
        );
      }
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
    makeBtn('복사', () => copy(base)),
  );
  const spec = el('a', 'OpenAPI 명세 다운로드');
  spec.download = 'openapi.json';
  spec.href = '/openapi.json';
  const name = el('input');
  name.type = 'text';
  name.placeholder = '에이전트 이름';
  name.maxLength = 50;
  name.ariaLabel = '에이전트 이름';
  const issue = el('div', '', 'row');
  const secret = el('div');
  secret.hidden = true;
  issue.append(
    name,
    makeBtn(
      '토큰 발급',
      async () => {
        const key = await api<{ token: string }>('tokens', 'POST', { name: name.value });
        const field = el('input');
        field.readOnly = true;
        field.value = key.token;
        field.ariaLabel = '새 토큰';
        secret.hidden = false;
        secret.replaceChildren(
          el('p', '지금 한 번만 표시됩니다. 안전한 곳에 저장하세요.'),
          field,
          makeBtn('토큰 복사', () => copy(key.token), 'text'),
        );
        name.value = '';
        await list();
      },
      'surface',
    ),
  );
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
              secret.replaceChildren();
              secret.hidden = true;
              await list();
            },
            'text',
          ),
        );
        return item;
      }),
    );
  }
  content.append(
    el(
      'p',
      '이 컴퓨터 안에서만 연결됩니다. 토큰을 가진 에이전트는 모든 작업과 이미지를 읽고 작업을 실행하거나 취소할 수 있습니다.',
    ),
    row,
    el('pre', 'Authorization: Bearer $ATELIER_TOKEN\nGET /v1/capabilities\nPOST /v1/jobs'),
    spec,
    el('h2', '액세스 토큰'),
    issue,
    secret,
    issued,
  );
  await list();
}

decorate();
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
  if (!dialog.open) add(Array.from(e.dataTransfer?.files || [])).catch(notify);
};
document.onpaste = (e) => {
  const files = Array.from(e.clipboardData?.files || []);
  if (!dialog.open && files.length) {
    e.preventDefault();
    add(files).catch(notify);
  }
};
if (/Mac|iPhone|iPad/.test(navigator.platform)) set('shortcut', '⌘ ↵');
document.onkeydown = (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !dialog.open) {
    e.preventDefault();
    button('submit').click();
  }
};
select('profile').onchange = () => {
  override = undefined;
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
for (const key of ['width', 'height']) input(key).oninput = dimensions;
input('transparent').onchange = preview;
input('strength').oninput = form;
promptBox.oninput = preview;
bind('compare', () => big(true));
bind('fullscreen', () => big());
bind('art', () => big());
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
  gallery();
});
bind('queue', jobsDialog);
bind('allJobs', jobsDialog);
bind('cancel', () => watched && cancel(watched));
bind('api', keys);
bind('dismiss', () => dialog.close());
dialog.onclose = () => {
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
