import {
  groups,
  roles,
  label,
  usesModel,
  conflict,
  type Composition,
  type Feature,
  type Role,
} from './composition-types.js';
import type { Asset, Job } from '../server/store.js';
import { poseEditor, type PoseData } from './pose.js';

type Controls = {
  photos: () => Asset[];
  moveFirst: (i: number) => void;
  model: () => string;
  lora: () => string | undefined;
  strength: () => number;
  api: <T>(url: string, method?: string, data?: unknown) => Promise<T>;
  upload: (blob: Blob) => Promise<Asset>;
  modal: (title: string, large?: boolean) => void;
  button: (label: string, fn: () => unknown, cls?: string) => HTMLButtonElement;
  image: (id: string, label: string) => HTMLImageElement;
  refresh: () => void;
  locate: (id: string, query: string) => Promise<number[]>;
  plan: () => string;
};
export type Recipe = {
  mode: Composition['mode'];
  elements: (Pick<Feature, 'role' | 'method' | 'personal' | 'scale' | 'seam'> & { slot?: number })[];
};
const node = <T extends keyof HTMLElementTagNameMap>(tag: T, text = '', cls = '') => {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
};
function select(title: string, values: Record<string, string>, value: string, change: (s: string) => void) {
  const s = node('select');
  s.ariaLabel = title;
  s.title = title;
  for (const [key, t] of Object.entries(values)) s.add(new Option(t, key));
  s.value = value;
  s.onchange = () => change(s.value);
  return s;
}
function check(title: string, value: boolean, update: (v: boolean) => void) {
  const l = node('label'),
    c = node('input');
  c.type = 'checkbox';
  c.checked = value;
  c.onchange = () => update(c.checked);
  l.append(c, title);
  return l;
}
function bar(...children: (string | HTMLElement)[]) {
  const e = node('div', '', 'composeBar');
  e.append(...children);
  return e;
}
function slider(title: string, from: number, to: number, val: number, update: (v: number) => void) {
  const r = node('input'),
    v = node('output', String(val));
  r.type = 'range';
  r.ariaLabel = title;
  r.min = String(from);
  r.max = String(to);
  r.value = String(val);
  r.oninput = () => {
    v.value = r.value;
    update(+r.value);
  };
  return bar(title, r, v);
}
function canvas(w: number, h: number) {
  const c = node('canvas');
  c.width = w;
  c.height = h;
  return c;
}
function unit(n: number) {
  return Math.max(0, Math.min(1, n));
}
const content = () => document.getElementById('content')!;
export class Composer {
  plan?: Composition;
  capabilities?: { version: number; pose: boolean; locate: boolean };
  private recipe?: Recipe;
  private checkpoint?: NonNullable<Job['stages']>[number];
  private seen = new Set<string>();
  private analyzed = new Map<string, PoseData>();
  private token = 0;
  constructor(private ui: Controls) {}
  get enabled() {
    return !!(this.plan || this.recipe);
  }
  resume(job: Job, step: number) {
    if (!this.plan) return;
    this.checkpoint = step ? job.stages?.[step - 1] : undefined;
    this.plan.resume = step ? { job: job.id, step } : undefined;
  }
  reset(c?: Composition) {
    this.plan = c ? structuredClone(c) : undefined;
    this.seen = new Set(this.ui.photos().map((a) => a.id));
    this.analyzed.clear();
    this.recipe = undefined;
    this.checkpoint = undefined;
  }
  preset(): Recipe | undefined {
    return this.plan
      ? {
          mode: this.plan.mode,
          elements: this.plan.elements.map(({ source, role, method, personal, scale, seam }) => ({
            slot: this.ui.photos().findIndex((a) => a.id === source),
            role,
            method,
            personal,
            scale,
            seam,
          })),
        }
      : this.recipe;
  }
  apply(r?: Recipe) {
    this.reset();
    if (
      r &&
      ['together', 'staged'].includes(r.mode) &&
      Array.isArray(r.elements) &&
      r.elements.length &&
      r.elements.length <= 16 &&
      r.elements.every(
        (e) =>
          e &&
          Object.hasOwn(roles, e.role) &&
          ['paste', 'blend'].includes(e.method) &&
          (e.slot === undefined || (Number.isInteger(e.slot) && e.slot > 0 && e.slot <= 9)),
      )
    ) {
      this.recipe = r;
      this.sync();
    }
  }
  private fresh(a: Asset): Feature {
    return { source: a.id, role: 'item', method: 'blend' };
  }
  private needed() {
    return 1 + Math.max(...this.recipe!.elements.map((e, i) => e.slot ?? i + 1));
  }
  sync() {
    const refs = this.ui.photos();
    if (this.recipe && refs.length >= this.needed()) {
      const r = this.recipe;
      this.plan = {
        version: 1,
        target: refs[0].id,
        mode: r.mode,
        elements: r.elements.map(({ slot, ...e }, i) => ({
          ...e,
          source: refs[slot ?? i + 1].id,
          ...(e.method === 'paste' ? { placement: { x: 0.5, y: 0.5, width: 0.35, angle: 0 } } : {}),
        })),
      };
      this.recipe = undefined;
      this.seen = new Set(refs.map((a) => a.id));
    }
    const c = this.plan;
    if (!c) return;
    if (refs.length < 2) {
      this.reset();
      return;
    }
    if (c.target !== refs[0].id) {
      c.target = refs[0].id;
      delete c.protect;
      delete c.resume;
      for (const e of c.elements) {
        delete e.target_mask;
        delete e.joints;
        delete e.detected;
      }
      this.seen.clear();
    }
    const available = new Set(refs.slice(1).map((a) => a.id));
    if (c.resume && c.elements.slice(0, c.resume.step).some((e) => !available.has(e.source))) delete c.resume;
    c.elements = c.elements.filter((e) => available.has(e.source));
    for (const id of this.analyzed.keys()) if (!refs.some((a) => a.id === id)) this.analyzed.delete(id);
    for (const a of refs.slice(1))
      if (!this.seen.has(a.id) && !c.elements.some((e) => e.source === a.id) && c.elements.length < 16)
        c.elements.push(this.fresh(a));
    this.seen = new Set(refs.map((a) => a.id));
  }
  summary() {
    const box = document.getElementById('compositionSummary')!;
    const c = this.plan;
    document.getElementById('composeRow')!.hidden = !this.capabilities;
    document.getElementById('composeOff')!.hidden = !this.enabled;
    document.getElementById('compose')!.textContent = c ? '참조 합성 설정' : '참조 합성';
    box.hidden = !this.enabled;
    if (this.recipe) box.textContent = '합성 프리셋에 대상 포함 사진 ' + this.needed() + '장이 필요합니다.';
    if (!c) return;
    const rows = groups(c),
      lora = this.ui.lora();
    box.replaceChildren(
      node(
        'strong',
        '대상 ① · ' + (c.mode === 'staged' ? '단계별' : '한 번에') + ' · ' + rows.length + '단계',
      ),
    );
    rows.forEach((g, i) => {
      const model = usesModel(g);
      const suffix =
        model && lora && g[0].personal !== false
          ? ' · LoRA ' + Math.round((g[0].scale ?? this.ui.strength()) * 100) + '%'
          : '';
      const sources = g
        .map((e) => String(this.ui.photos().findIndex((a) => a.id === e.source) + 1))
        .join(', ');
      box.append(
        node(
          'div',
          i + 1 + '. ' + label(g) + ' · 사진 ' + sources + ' · ' + (model ? 'AI 편집' : '붙이기') + suffix,
        ),
      );
    });
    if (c.protect) box.append(node('span', '보호 영역 적용'));
    if (c.resume) box.append(node('strong', c.resume.step + 1 + '단계부터 다시 시작'));
  }
  request() {
    if (this.recipe) throw Error('합성 프리셋에 대상 포함 사진 ' + this.needed() + '장이 필요합니다.');
    const c = this.plan;
    if (!c) return;
    if (!c.elements.length) throw Error('가져올 요소를 추가하세요.');
    const warning = conflict(c);
    if (warning) throw Error(warning);
    return structuredClone(c);
  }
  private screen(title: string) {
    this.token++;
    this.ui.modal(title, true);
    const wrap = node('div', '', 'composition');
    content().append(wrap);
    return wrap;
  }
  open() {
    if (this.recipe) this.request();
    const refs = this.ui.photos();
    if (refs.length < 2) throw Error('대상과 참조 사진을 합쳐 두 장 이상 추가하세요.');
    if (!this.plan) {
      this.plan = {
        version: 1,
        mode: 'staged',
        target: refs[0].id,
        elements: refs.slice(1).map((a) => this.fresh(a)),
      };
      this.seen = new Set(refs.map((a) => a.id));
    }
    const c = this.plan;
    const root = this.screen('참조 합성');
    const b = this.ui.button,
      refresh = () => {
        this.ui.refresh();
        this.open();
      };
    const add = (a: Asset) => {
      if (c.elements.length >= 16) throw Error('요소는 16개까지 선택하세요.');
      c.elements.push(this.fresh(a));
      refresh();
    };
    const choices = node('div', '', 'composePhotos');
    refs.forEach((a, i) => {
      const card = node('div', '', i ? '' : 'target');
      card.append(
        this.ui.image(a.id, '사진 ' + (i + 1)),
        node('b', i ? '참조 ' + (i + 1) : '① 편집 대상'),
        node('small', a.width + ' × ' + a.height),
      );
      if (i) {
        card.append(
          b('요소 추가', () => add(a), 'small surface'),
          b(
            '대상으로 지정',
            () => {
              this.ui.moveFirst(i);
              refresh();
            },
            'text small',
          ),
        );
      } else {
        card.append(
          b(
            c.protect ? '보호 영역 수정' : '보호할 곳',
            () =>
              this.mask(a, c.protect, '보호할 영역', (v) => {
                c.protect = v;
                delete c.resume;
              }),
            'small surface',
          ),
        );
      }
      choices.append(card);
    });
    const mode = select('합성 순서', { staged: '단계별 합성', together: '한 번에 합성' }, c.mode, (v) => {
      c.mode = v as Composition['mode'];
      delete c.resume;
      refresh();
    });
    const title = bar(node('strong', '사진과 적용 순서'), mode);
    const info = node(
      'p',
      this.ui.model() + (this.ui.lora() ? ' · ' + this.ui.lora() : '') + '\n' + this.ui.plan(),
      'tiny',
    );
    root.append(title, choices, info);
    if (refs.length === 2 && c.elements.length === 1 && c.elements[0].role === 'item' && !c.elements[0].note)
      root.append(node('span', '아래에서 ‘소품’을 눌러 포즈, 옷, 머리 등 가져올 요소를 선택하세요.', 'tiny'));
    if (c.resume)
      root.append(
        bar(
          '앞 ' + c.resume.step + '단계의 결과를 사용합니다. 적용할 곳은 첫 번째 중간 결과에서 표시하세요.',
          b('처음부터', () => {
            delete c.resume;
            refresh();
          }),
        ),
      );
    const order = node('div', '', 'composeList');
    c.elements.forEach((e, i) => {
      const idx = refs.findIndex((a) => a.id === e.source);
      if (idx <= 0) return;
      const row = node('section', '', 'composeEntry');
      const thumb = this.ui.image(e.source, '사진 ' + (idx + 1));
      const change = (offset: number) => {
        const j = i + offset;
        if (j < 0 || j >= c.elements.length) return;
        c.elements.splice(j, 0, ...c.elements.splice(i, 1));
        refresh();
      };
      const role = select('요소 ' + (i + 1), roles, e.role, (v) => {
        e.role = v as Role;
        if (e.role === 'pose') {
          e.method = 'blend';
          delete e.placement;
          delete e.seam;
        } else {
          delete e.joints;
          delete e.detected;
          delete e.hands;
          delete e.face;
        }
        refresh();
      });
      const method = select(
        '처리 방식',
        { blend: '자연스럽게 그리기', paste: '그대로 붙이기' },
        e.method,
        (v) => {
          e.method = v as Feature['method'];
          if (v === 'paste') {
            e.placement = { x: 0.5, y: 0.5, width: 0.35, angle: 0 };
            c.mode = 'staged';
          } else {
            delete e.placement;
            delete e.seam;
          }
          refresh();
        },
      );
      const head = bar(thumb, node('b', i + 1 + ' · 사진 ' + (idx + 1)), role);
      if (e.role !== 'pose') head.append(method);
      const up = b('↑', () => change(-1), 'surface small'),
        down = b('↓', () => change(1), 'surface small');
      up.title = '앞으로';
      down.title = '뒤로';
      up.disabled = i <= (c.resume?.step ?? 0);
      down.disabled = i === c.elements.length - 1;
      head.append(
        up,
        down,
        b(
          '삭제',
          () => {
            c.elements.splice(i, 1);
            refresh();
          },
          'text small',
        ),
      );
      const controls = bar();
      if (e.role === 'pose') {
        controls.append(
          b(e.joints ? '관절 편집' : '포즈 추출·편집', () => this.pose(e, refs[idx], refs[0]), 'surface'),
        );
        controls.append(node('span', e.joints ? '관절 그림 참조' : '포즈 사진 참조', 'tiny'));
      }
      if (!e.joints)
        controls.append(
          b(e.source_mask ? '가져올 부분 수정' : '가져올 부분', () =>
            this.mask(refs[idx], e.source_mask, '가져올 부분', (v) => {
              e.source_mask = v;
            }),
          ),
        );
      controls.append(
        b(e.target_mask ? '적용 영역 수정' : '적용할 곳', () =>
          this.mask(
            refs[0],
            e.target_mask,
            '적용할 영역',
            (v) => {
              e.target_mask = v;
            },
            c.resume ? this.checkpoint : undefined,
          ),
        ),
      );
      if (e.method === 'paste') {
        controls.append(
          b('위치·크기·회전', () => this.position(e, refs[idx], refs[0])),
          check('경계만 AI 보정', !!e.seam, (v) => {
            e.seam = v;
            refresh();
          }),
        );
      }
      const note = node('input');
      note.type = 'text';
      note.placeholder =
        e.role === 'pose'
          ? '예) 팔은 몸 앞으로, 얼굴과 옷은 유지'
          : '추가 지시 · 예) 소매 길이와 단추 모양 유지';
      note.value = e.note ?? '';
      note.maxLength = 300;
      note.ariaLabel = '요소별 추가 지시';
      note.oninput = () => {
        e.note = note.value;
      };
      row.append(head, controls);
      if (usesModel([e])) {
        row.append(note);
        if (this.ui.lora() && c.mode === 'staged') {
          const style = bar(
            check('내 LoRA', e.personal !== false, (v) => {
              e.personal = v;
              refresh();
            }),
          );
          if (e.personal !== false)
            style.append(
              slider('강도 %', 1, 100, Math.round((e.scale ?? this.ui.strength()) * 100), (v) => {
                e.scale = v / 100;
                this.summary();
              }),
            );
          row.append(style);
        }
        if (!e.target_mask && e.method !== 'paste')
          row.append(node('span', '적용 영역 미지정 · 보호한 곳 외에는 전체가 바뀔 수 있습니다.', 'tiny'));
      }
      if (c.resume && i < c.resume.step) {
        row.inert = true;
        row.classList.add('locked');
        row.prepend(node('small', '저장된 단계'));
      }
      order.append(row);
    });
    root.append(order);
    const warning = conflict(c);
    if (warning) root.append(node('p', warning));
    const calls = groups(c)
      .slice(c.resume?.step ?? 0)
      .filter(usesModel).length;
    const foot = bar(
      node('span', '요소 ' + c.elements.length + '개 · AI 편집 ' + calls + '회 / 장'),
      b('합성 해제', () => {
        this.reset();
        this.ui.refresh();
        (document.getElementById('dialog') as HTMLDialogElement).close();
      }),
      b(
        '설정 완료',
        () => {
          this.request();
          this.ui.refresh();
          (document.getElementById('dialog') as HTMLDialogElement).close();
        },
        'primary',
      ),
    );
    foot.classList.add('composeFoot');
    root.append(foot);
    this.summary();
  }
  private async pose(e: Feature, src: Asset, dst: Asset) {
    const root = this.screen('포즈 추출과 관절 편집');
    await poseEditor(
      root,
      src,
      dst,
      e,
      this.ui.image(dst.id, '대상'),
      this.ui.image(src.id, '참조 사진'),
      async (id) => {
        if (!this.capabilities?.pose) throw Error('자동 추출을 사용하려면 DWPose를 설치하세요.');
        if (!this.analyzed.has(id))
          this.analyzed.set(id, await this.ui.api<PoseData>('assets/' + id + '/pose', 'POST', {}));
        return this.analyzed.get(id)!;
      },
      this.ui.button,
      () => this.open(),
    );
  }
  private async mask(
    a: Asset,
    id: string | undefined,
    title: string,
    save: (v?: string) => void,
    stage?: NonNullable<Job['stages']>[number],
  ) {
    const root = this.screen(title),
      b = this.ui.button,
      token = this.token;
    const pic = this.ui.image(stage?.outputs[0]?.id ?? a.id, '선택할 사진'),
      w = a.width,
      h = a.height;
    const prior = id ? this.ui.image(id, '기존 선택') : undefined;
    await Promise.all([pic.decode(), prior?.decode()]);
    const k = Math.min(1, 1400 / Math.max(w, h));
    const layer = canvas(Math.round(w * k), Math.round(h * k)),
      ctx = layer.getContext('2d')!;
    layer.className = 'composeCanvas';
    const color = title.startsWith('보호') ? '#55e4c3' : '#b686ff';
    let tool = 'box',
      radius = 5;
    type Stroke = { tool: string; radius: number; points: number[][] };
    const strokes: Stroke[] = [];
    // Paint transparent selections for the preview. Composite over black only on export.
    const preview = canvas(layer.width, layer.height),
      sub = preview.getContext('2d')!;
    let priorMask: HTMLCanvasElement | undefined;
    if (prior) {
      const data = canvas(w, h),
        p = data.getContext('2d')!;
      p.drawImage(prior, 0, 0);
      const pixels = p.getImageData(0, 0, w, h);
      for (let i = 0; i < pixels.data.length; i += 4) pixels.data[i + 3] = pixels.data[i];
      p.putImageData(pixels, 0, 0);
      priorMask = data;
    }
    function paintMask(paint: CanvasRenderingContext2D, fill: string) {
      paint.save();
      paint.clearRect(0, 0, paint.canvas.width, paint.canvas.height);
      paint.scale(paint.canvas.width / w, paint.canvas.height / h);
      paint.fillStyle = paint.strokeStyle = fill;
      if (priorMask) {
        paint.drawImage(priorMask, 0, 0);
        paint.globalCompositeOperation = 'source-in';
        paint.fillRect(0, 0, w, h);
      }
      for (const s of strokes) {
        const first = s.points[0],
          last = s.points.at(-1)!;
        paint.globalCompositeOperation = s.tool === 'erase' ? 'destination-out' : 'source-over';
        if (s.tool === 'box') paint.fillRect(first[0], first[1], last[0] - first[0], last[1] - first[1]);
        else {
          paint.lineWidth = s.radius;
          paint.lineCap = 'round';
          paint.lineJoin = 'round';
          paint.beginPath();
          paint.moveTo(first[0] - 0.01, first[1]);
          for (const [x, y] of s.points) paint.lineTo(x, y);
          paint.stroke();
        }
      }
      paint.restore();
    }
    function render() {
      paintMask(sub, color);
      const cw = stage?.content_width ?? pic.naturalWidth,
        ch = stage?.content_height ?? pic.naturalHeight;
      const left = Math.floor((pic.naturalWidth - cw) / 2),
        top = Math.floor((pic.naturalHeight - ch) / 2);
      ctx.clearRect(0, 0, layer.width, layer.height);
      ctx.drawImage(pic, left, top, cw, ch, 0, 0, layer.width, layer.height);
      ctx.globalAlpha = 0.57;
      ctx.drawImage(preview, 0, 0);
      ctx.globalAlpha = 1;
    }
    function point(e: PointerEvent) {
      const r = layer.getBoundingClientRect();
      return [unit((e.clientX - r.left) / r.width) * w, unit((e.clientY - r.top) / r.height) * h];
    }
    layer.onpointerdown = (event) => {
      layer.setPointerCapture(event.pointerId);
      strokes.push({ tool, radius: (radius / 100) * Math.min(w, h), points: [point(event)] });
      render();
    };
    layer.onpointermove = (event) => {
      if (layer.hasPointerCapture(event.pointerId) && strokes.length) {
        strokes.at(-1)!.points.push(point(event));
        render();
      }
    };
    const tools = bar(
      select('선택 도구', { box: '사각형 추가', brush: '브러시 추가', erase: '지우개' }, tool, (t) => {
        tool = t;
      }),
      slider('굵기', 1, 40, radius, (v) => {
        radius = v;
      }),
      b('되돌리기', () => {
        strokes.pop();
        render();
      }),
    );
    const query = node('input');
    query.placeholder = '예) 왼쪽 인물의 재킷';
    query.maxLength = 120;
    const find = b('이름으로 찾기', async () => {
      if (!query.value.trim()) throw Error('찾을 물건이나 부위를 입력하세요.');
      find.disabled = true;
      find.textContent = 'MLX 분석 대기 중…';
      try {
        const [x, y, r, bottom] = await this.ui.locate(a.id, query.value.trim());
        strokes.push({
          tool: 'box',
          radius: 0,
          points: [
            [x * w, y * h],
            [r * w, bottom * h],
          ],
        });
        render();
      } finally {
        find.disabled = false;
        find.textContent = '이름으로 찾기';
      }
    });
    const confirm = b(
      '선택 적용',
      async () => {
        if (!strokes.length && !id) throw Error('사진 위에 적용할 부분을 표시하세요.');
        confirm.disabled = true;
        try {
          const selection = canvas(w, h),
            paint = selection.getContext('2d')!;
          paintMask(paint, 'white');
          if (!paint.getImageData(0, 0, w, h).data.some((v, i) => i % 4 === 3 && v > 0))
            throw Error('선택된 영역이 없습니다. 영역을 표시하거나 선택을 해제하세요.');
          paint.globalCompositeOperation = 'destination-over';
          paint.fillStyle = 'black';
          paint.fillRect(0, 0, w, h);
          const blob = await new Promise<Blob>((resolve, reject) =>
            selection.toBlob((v) => (v ? resolve(v) : reject(Error('마스크를 저장할 수 없습니다.')))),
          );
          const result = await this.ui.upload(blob);
          if (this.token === token) {
            save(result.id);
            this.open();
          }
        } finally {
          confirm.disabled = false;
        }
      },
      'primary',
    );
    root.append(node('p', title + '을 드래그해 표시하세요. 사각형과 브러시를 함께 쓸 수 있습니다.'), tools);
    if (this.capabilities?.locate && !stage) root.append(bar(query, find));
    root.append(
      layer,
      bar(
        b('취소', () => this.open()),
        b('선택 해제', () => {
          save();
          this.open();
        }),
        confirm,
      ),
    );
    render();
  }
  private async position(e: Feature, src: Asset, dst: Asset) {
    const root = this.screen('붙일 위치와 크기'),
      b = this.ui.button;
    const pic = this.ui.image(src.id, '출처'),
      bg = this.ui.image(dst.id, '대상');
    const mask = e.source_mask ? this.ui.image(e.source_mask, '선택') : undefined;
    await Promise.all([pic.decode(), bg.decode(), mask?.decode()]);
    const k = Math.min(1, 1280 / Math.max(dst.width, dst.height)),
      view = canvas(Math.round(dst.width * k), Math.round(dst.height * k));
    view.className = 'composeCanvas';
    const ctx = view.getContext('2d')!,
      l = canvas(src.width, src.height),
      p = l.getContext('2d')!;
    p.drawImage(pic, 0, 0);
    let x0 = 0,
      x1 = l.width,
      y0 = 0,
      y1 = l.height;
    if (mask) {
      const pixels = p.getImageData(0, 0, l.width, l.height);
      p.drawImage(mask, 0, 0);
      const alpha = p.getImageData(0, 0, l.width, l.height);
      x0 = l.width;
      x1 = 0;
      y0 = l.height;
      y1 = 0;
      for (let i = 0; i < pixels.data.length; i += 4) {
        pixels.data[i + 3] *= alpha.data[i] / 255;
        if (!pixels.data[i + 3]) continue;
        const x = (i / 4) % l.width,
          y = Math.floor(i / 4 / l.width);
        x0 = Math.min(x, x0);
        y0 = Math.min(y, y0);
        x1 = Math.max(x + 1, x1);
        y1 = Math.max(y + 1, y1);
      }
      if (x1 <= x0 || y1 <= y0) {
        root.append(
          node('p', '가져올 부분을 다시 선택하세요.'),
          b('돌아가기', () => this.open()),
        );
        return;
      }
      p.putImageData(pixels, 0, 0);
    }
    const box = { ...e.placement! };
    const draw = () => {
      const w = box.width * view.width,
        h = (w * (y1 - y0)) / (x1 - x0);
      ctx.clearRect(0, 0, view.width, view.height);
      ctx.drawImage(bg, 0, 0, view.width, view.height);
      ctx.save();
      ctx.translate(box.x * view.width, box.y * view.height);
      ctx.rotate((box.angle * Math.PI) / 180);
      ctx.drawImage(l, x0, y0, x1 - x0, y1 - y0, -w / 2, -h / 2, w, h);
      ctx.restore();
    };
    const move = (ev: PointerEvent) => {
      const r = view.getBoundingClientRect();
      box.x = unit((ev.clientX - r.left) / r.width);
      box.y = unit((ev.clientY - r.top) / r.height);
      draw();
    };
    view.onpointerdown = (ev) => {
      view.setPointerCapture(ev.pointerId);
      move(ev);
    };
    view.onpointermove = (ev) => {
      if (view.hasPointerCapture(ev.pointerId)) move(ev);
    };
    root.append(
      node('p', '화면에서 원하는 위치로 끌어 놓으세요. 적용·보호 영역은 실제 합성 단계에서 반영됩니다.'),
      view,
      bar(
        slider('너비 %', 1, 200, Math.round(box.width * 100), (v) => {
          box.width = v / 100;
          draw();
        }),
        slider('회전 °', -180, 180, box.angle, (v) => {
          box.angle = v;
          draw();
        }),
      ),
      bar(
        b('취소', () => this.open()),
        b(
          '배치 적용',
          () => {
            e.placement = box;
            this.open();
          },
          'primary',
        ),
      ),
    );
    draw();
  }
}
