import type { Feature, Point } from './composition-types.js';
import type { Asset } from '../server/store.js';

export type PoseData = { model: string; width: number; height: number; people: Point[][] };
const bones = [
  [5, 6],
  [5, 7],
  [7, 9],
  [6, 8],
  [8, 10],
  [5, 11],
  [6, 12],
  [11, 12],
  [11, 13],
  [13, 15],
  [12, 14],
  [14, 16],
  [0, 5],
  [0, 6],
];
const colors = ['#ff6546', '#fcad32', '#ffe758', '#49ee92', '#26e0ec', '#599afe', '#b985ff'];
const clamp = (n: number) => Math.min(1, Math.max(0, n));
const names = [
  '코',
  '왼눈',
  '오른눈',
  '왼귀',
  '오른귀',
  '왼어깨',
  '오른어깨',
  '왼팔꿈치',
  '오른팔꿈치',
  '왼손목',
  '오른손목',
  '왼골반',
  '오른골반',
  '왼무릎',
  '오른무릎',
  '왼발목',
  '오른발목',
];
const standing = [
  [0.5, 0.14],
  [0.52, 0.12],
  [0.48, 0.12],
  [0.55, 0.14],
  [0.45, 0.14],
  [0.61, 0.25],
  [0.39, 0.25],
  [0.64, 0.4],
  [0.36, 0.4],
  [0.65, 0.51],
  [0.35, 0.51],
  [0.58, 0.53],
  [0.42, 0.53],
  [0.6, 0.72],
  [0.4, 0.72],
  [0.62, 0.92],
  [0.38, 0.92],
];

function torso(p: Point[], a: Asset) {
  const mid = (i: number, j: number) => [
    ((p[i][0] + p[j][0]) * a.width) / 2,
    ((p[i][1] + p[j][1]) * a.height) / 2,
  ];
  if ([5, 6, 11, 12].some((i) => p[i][2] < 0.3)) return;
  const [x, y] = mid(11, 12),
    [u, v] = mid(5, 6);
  return { x, y, length: Math.max(1, Math.hypot(x - u, y - v)) };
}
export function align(p: Point[], src: Asset, dst: Asset, target?: Point[]) {
  const old = torso(p, src),
    next = target && torso(target, dst);
  const scale =
    old && next ? next.length / old.length : Math.min(dst.width / src.width, dst.height / src.height);
  return p.map(([x, y, c]): Point => {
    const u =
      ((x * src.width - (old && next ? old.x : src.width / 2)) * scale +
        (old && next ? next.x : dst.width / 2)) /
      dst.width;
    const v =
      ((y * src.height - (old && next ? old.y : src.height / 2)) * scale +
        (old && next ? next.y : dst.height / 2)) /
      dst.height;
    return [clamp(u), clamp(v), u === clamp(u) && v === clamp(v) ? c : 0];
  });
}
function draw(ctx: CanvasRenderingContext2D, pts: Point[], hands: boolean, face: boolean, selected = -1) {
  const { width: w, height: h } = ctx.canvas;
  const radius = Math.max(3, Math.min(w, h) / 85);
  const line = (a: number, b: number, i: number, thick: number) => {
    if (pts[a]?.[2] >= 0.3 && pts[b]?.[2] >= 0.3) {
      ctx.beginPath();
      ctx.moveTo(pts[a][0] * w, pts[a][1] * h);
      ctx.lineTo(pts[b][0] * w, pts[b][1] * h);
      ctx.lineWidth = thick;
      ctx.strokeStyle = colors[i % colors.length];
      ctx.stroke();
    }
  };
  bones.forEach(([a, b], i) => line(a, b, i, radius * 0.74));
  if (hands && pts.length === 133)
    for (const root of [91, 112])
      for (let f = 0; f < 5; f++) {
        let a = root;
        for (let b = root + 1 + 4 * f; b <= root + 4 * (f + 1); b++) {
          line(a, b, f, radius / 3);
          a = b;
        }
      }
  pts.forEach(([x, y, c], i) => {
    if ((i >= 17 && !(face && i >= 23 && i < 91)) || (c < 0.3 && selected !== i)) return;
    ctx.beginPath();
    ctx.arc(x * w, y * h, radius * (i === selected ? 1.55 : i >= 17 ? 0.26 : 0.83), 0, Math.PI * 2);
    ctx.fillStyle = i === selected ? '#ffe433' : 'white';
    ctx.fill();
    ctx.strokeStyle = '#181924';
    ctx.lineWidth = 1;
    ctx.stroke();
  });
}

type Button = (title: string, fn: () => unknown, cls?: string) => HTMLButtonElement;
export async function poseEditor(
  root: HTMLElement,
  source: Asset,
  target: Asset,
  element: Feature,
  photo: HTMLImageElement,
  sourcePhoto: HTMLImageElement,
  analyze: (id: string) => Promise<PoseData>,
  button: Button,
  back: () => void,
) {
  const bar = document.createElement('div'),
    tools = document.createElement('div'),
    end = document.createElement('div');
  for (const b of [bar, tools, end]) b.className = 'composeBar';
  const status = document.createElement('p'),
    hint = document.createElement('p');
  hint.textContent =
    '가져올 인물과 대상 인물을 선택하세요. 관절을 끌거나 목록에서 고른 뒤 원하는 위치를 누르세요.';
  const canvas = document.createElement('canvas');
  canvas.className = 'composeCanvas';
  const k = Math.min(1, 1280 / Math.max(target.width, target.height));
  canvas.width = Math.round(target.width * k);
  canvas.height = Math.round(target.height * k);
  const ctx = canvas.getContext('2d')!;
  const pair = document.createElement('div'),
    reference = document.createElement('canvas');
  pair.className = 'posePair';
  reference.width = Math.max(
    1,
    Math.round(source.width * Math.min(1, 640 / Math.max(source.width, source.height))),
  );
  reference.height = Math.max(
    1,
    Math.round(source.height * Math.min(1, 640 / Math.max(source.width, source.height))),
  );
  reference.ariaLabel = '참조 사진과 감지한 자세';
  canvas.ariaLabel = '편집 대상과 적용할 자세';
  pair.append(reference, canvas);
  let detected = element.detected;
  const from = document.createElement('select'),
    to = document.createElement('select'),
    joint = document.createElement('select');
  from.ariaLabel = '포즈 출처 인물';
  to.ariaLabel = '대상 인물';
  joint.ariaLabel = '편집할 관절';
  to.add(new Option('대상 중앙', '-1'));
  joint.add(new Option('관절 끌기', '-1'));
  joint.add(new Option('전체 이동', '-2'));
  names.forEach((n, i) => joint.add(new Option(n, String(i))));
  let points: Point[] = element.joints
    ? structuredClone(element.joints)
    : standing.map(([x, y]) => [x, y, 1]);
  let original = structuredClone(points),
    hands = !!element.hands,
    face = !!element.face;
  let a: Point[][] = [],
    b: Point[][] = [],
    origin = element.joints ? '저장된 자세' : '수동 기본 자세 · 사진에서 추출을 눌러 시작하세요';
  const apply = button(
    '관절 그림 적용',
    () => {
      if (points.slice(0, 17).filter((p) => p[2] >= 0.3).length < 3)
        throw Error('몸 관절을 세 개 이상 지정하세요.');
      Object.assign(element, { joints: points, hands, face, detected });
      delete element.source_mask;
      back();
    },
    'primary',
  );
  const redraw = () => {
    const preview = reference.getContext('2d')!;
    preview.clearRect(0, 0, reference.width, reference.height);
    preview.drawImage(sourcePhoto, 0, 0, reference.width, reference.height);
    if (a[+from.value]) draw(preview, a[+from.value], hands, face);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(photo, 0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#0a0b1144';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    draw(ctx, points, hands, face, +joint.value);
    const missing = names.filter((_, i) => points[i][2] < 0.3);
    status.textContent =
      origin +
      ' · 몸 관절 ' +
      (17 - missing.length) +
      ' / 17개' +
      (missing.length ? ' · 제외된 관절은 ' + missing.join(', ') + '입니다.' : '');
  };
  const fit = () => {
    if (!a[+from.value]) return;
    detected = {
      model: 'DWPose-384',
      person: +from.value + 1,
      target_person: +to.value >= 0 ? +to.value + 1 : undefined,
    };
    origin =
      torso(a[+from.value], source) && b[+to.value] && torso(b[+to.value], target)
        ? '몸통에 맞춤'
        : '사진 중앙에 맞춤 · 위치와 크기를 확인하세요';
    points = align(a[+from.value], source, target, b[+to.value]);
    original = structuredClone(points);
    redraw();
  };
  const analyzeBtn = button(
    '사진에서 추출',
    async () => {
      analyzeBtn.disabled = apply.disabled = true;
      status.textContent = 'CPU로 인물을 찾고 있습니다…';
      try {
        a = (await analyze(source.id)).people;
        if (!root.isConnected) return;
        if (!a.length) throw Error('인물을 찾지 못했습니다. 직접 관절을 조정하거나 다른 사진을 선택하세요.');
        b = (await analyze(target.id)).people;
        from.replaceChildren();
        to.length = 1;
        const add = (s: HTMLSelectElement, ps: Point[][], name: string) =>
          ps.forEach((p, i) => {
            const center = p.slice(0, 17).filter((v) => v[2] >= 0.3);
            const x = center.reduce((v, t) => v + t[0], 0) / center.length;
            s.add(new Option(name + ' ' + (i + 1) + ' · 가로 ' + Math.round(x * 100) + '%', String(i)));
          });
        add(from, a, '참조');
        add(to, b, '대상');
        from.hidden = false;
        to.hidden = false;
        if (detected?.person && a[detected.person - 1]) from.value = String(detected.person - 1);
        if (detected?.target_person && b[detected.target_person - 1])
          to.value = String(detected.target_person - 1);
        else if (b.length === 1) to.value = '0';
        fit();
      } catch (e) {
        status.textContent = (e as Error).message;
      } finally {
        analyzeBtn.disabled = apply.disabled = false;
      }
    },
    'primary',
  );
  from.hidden = to.hidden = true;
  from.onchange = to.onchange = fit;
  joint.onchange = redraw;
  let last: [number, number] | undefined,
    active = -1;
  function move(e: PointerEvent) {
    const r = canvas.getBoundingClientRect();
    const x = clamp((e.clientX - r.left) / r.width),
      y = clamp((e.clientY - r.top) / r.height);
    if (e.type === 'pointerdown') {
      canvas.setPointerCapture(e.pointerId);
      active = +joint.value;
      if (active === -1) {
        let d = 32;
        points.slice(0, 17).forEach(([u, v, c], i) => {
          const t = Math.hypot((u - x) * r.width, (v - y) * r.height);
          if (c >= 0.3 && t < d) {
            active = i;
            d = t;
          }
        });
      }
    }
    if (active === -2 && last) {
      const [u, v] = last;
      points = points.map(([px, py, c]) => [clamp(px + x - u), clamp(py + y - v), c]);
    }
    if (active >= 0) points[active] = [x, y, 1];
    last = [x, y];
    redraw();
  }
  canvas.onpointerdown = move;
  canvas.onpointermove = (e) => {
    if (canvas.hasPointerCapture(e.pointerId)) move(e);
  };
  canvas.onlostpointercapture = () => {
    active = -1;
    last = undefined;
  };
  const flip = () => {
    points = points.map(([x, y, c]) => [1 - x, y, c]);
    redraw();
  };
  function scale(f: number) {
    const t = torso(points, target);
    const x = t ? t.x / target.width : 0.5,
      y = t ? t.y / target.height : 0.5;
    points = points.map(([u, v, c]) => [clamp(x + (u - x) * f), clamp(y + (v - y) * f), c]);
    redraw();
  }
  function download(data: Blob, ext: string) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(data);
    link.download = 'pose.' + ext;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 3000);
  }
  const file = document.createElement('input');
  file.type = 'file';
  file.accept = '.json';
  file.hidden = true;
  file.onchange = async () => {
    try {
      const f = file.files?.[0];
      if (!f || f.size > 65536) throw Error();
      const data = JSON.parse(await f.text());
      if (
        !Array.isArray(data.points) ||
        ![17, 133].includes(data.points.length) ||
        !data.points.every(
          (p: number[]) =>
            Array.isArray(p) && p.length === 3 && p.every((n) => Number.isFinite(n) && clamp(n) === n),
        )
      )
        throw Error();
      points = data.points;
      detected = undefined;
      a = [];
      b = [];
      from.hidden = to.hidden = true;
      original = structuredClone(points);
      origin = '불러온 자세';
      redraw();
    } catch {
      status.textContent = '이 편집기에서 저장한 포즈 JSON 파일을 선택하세요.';
    }
    file.value = '';
  };
  bar.append(
    analyzeBtn,
    from,
    to,
    joint,
    button('좌우 반전', flip),
    button('크게', () => scale(1.08)),
    button('작게', () => scale(1 / 1.08)),
    button('선택 관절 제외', () => {
      if (+joint.value < 0) throw Error('목록에서 제외할 관절을 고르세요.');
      points[+joint.value][2] = 0;
      joint.value = '-1';
      redraw();
    }),
    button('원위치', () => {
      points = structuredClone(original);
      redraw();
    }),
  );
  for (const name of ['손가락', '얼굴 방향']) {
    const box = document.createElement('label'),
      toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.checked = name === '손가락' ? hands : face;
    toggle.onchange = () => {
      if (name === '손가락') hands = toggle.checked;
      else face = toggle.checked;
      redraw();
    };
    box.append(toggle, name);
    tools.append(box);
  }
  tools.append(
    button('JSON 저장', () =>
      download(
        new Blob(
          [
            JSON.stringify({
              version: 1,
              format: points.length === 133 ? 'coco-wholebody' : 'coco',
              source_width: source.width,
              source_height: source.height,
              detected,
              width: target.width,
              height: target.height,
              points,
            }),
          ],
          { type: 'application/json' },
        ),
        'json',
      ),
    ),
    file,
    button('불러오기', () => file.click()),
    button('관절 그림 저장', () => {
      const image = document.createElement('canvas');
      image.width = target.width;
      image.height = target.height;
      const c = image.getContext('2d')!;
      c.fillRect(0, 0, image.width, image.height);
      draw(c, points, hands, face);
      image.toBlob((b) => b && download(b, 'png'));
    }),
  );
  end.append(
    button('취소', back),
    button('원래 포즈 사진 사용', () => {
      delete element.joints;
      delete element.detected;
      back();
    }),
    apply,
  );
  root.append(hint, bar, pair, status, tools, end);
  await Promise.all([photo.decode(), sourcePhoto.decode()]);
  redraw();
}
