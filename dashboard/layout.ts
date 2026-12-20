type Side = 'left' | 'right';
type Preference = { collapsed: boolean; width?: number };
const main = document.querySelector('main')!;
const storageKey = 'atelier.panels.v1';
const sides: Side[] = ['left', 'right'];
const preferences: Record<Side, Preference> = { left: { collapsed: false }, right: { collapsed: false } };
const handles = {
  left: document.getElementById('resizeLeft')!,
  right: document.getElementById('resizeRight')!,
};
const toggles = {
  left: document.getElementById('toggleLeft')!,
  right: document.getElementById('toggleRight')!,
};
const widths = { left: 0, right: 0 };
const minimum = { left: 300, right: 192 };
const maximum = { left: 560, right: 520 };
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(Math.round(v), hi));

function save() {
  try {
    localStorage.setItem(storageKey, JSON.stringify(preferences));
  } catch {
    // Resizing still works when the browser disallows storage.
  }
}

function layout() {
  const width = main.clientWidth;
  const desktop = matchMedia('(min-width: 961px)').matches;
  const wide = width > 1180;
  const left = preferences.left;
  const right = preferences.right;
  // Keep a usable canvas. Temporary constraints never overwrite a saved preference.
  const budget = width - (desktop ? 440 : 410);
  const defaultLeft = wide ? clamp(width * 0.26, 314, 374) : desktop ? 300 : 305;
  const defaultRight = wide ? clamp(width * 0.188, 220, 285) : 192;
  const reserve = desktop && !right.collapsed ? minimum.right : 0;
  widths.left = left.collapsed
    ? 0
    : clamp(left.width ?? defaultLeft, minimum.left, Math.min(maximum.left, budget - reserve));
  widths.right = reserve
    ? clamp(right.width ?? defaultRight, minimum.right, Math.min(maximum.right, budget - widths.left))
    : 0;
  for (const side of sides) {
    const toggle = toggles[side],
      handle = handles[side];
    const collapsed = preferences[side].collapsed;
    const panel = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    panel.hidden = collapsed;
    toggle.title = (side === 'left' ? '이미지 설정' : '예시와 기록') + (collapsed ? ' 펼치기' : ' 접기');
    toggle.setAttribute('aria-label', toggle.title);
    toggle.setAttribute('aria-expanded', String(!collapsed));
    main.style.setProperty('--' + side + '-width', widths[side] + 'px');
    handle.hidden = !widths[side] || matchMedia('(max-width: 740px)').matches;
    if (handle.hidden) continue;
    const other = widths[side === 'left' ? 'right' : 'left'];
    handle.setAttribute('aria-valuemin', String(minimum[side]));
    handle.setAttribute('aria-valuemax', String(Math.min(maximum[side], budget - other)));
    handle.setAttribute('aria-valuenow', String(widths[side]));
    handle.setAttribute('aria-valuetext', widths[side] + '픽셀');
  }
}

export function openSettings() {
  if (!preferences.left.collapsed) return;
  preferences.left.collapsed = false;
  layout();
  save();
}

export function setupLayout() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
    for (const side of sides) {
      preferences[side].collapsed = saved?.[side]?.collapsed === true;
      const w = saved?.[side]?.width;
      if (Number.isFinite(w)) preferences[side].width = clamp(w, minimum[side], maximum[side]);
    }
  } catch {
    // Ignore invalid settings from an earlier version.
  }
  for (const side of sides) {
    const handle = handles[side],
      pref = preferences[side];
    const direction = side === 'left' ? 1 : -1;
    toggles[side].onclick = () => {
      pref.collapsed = !pref.collapsed;
      layout();
      save();
    };
    const resize = (width: number) => {
      pref.width = clamp(width, minimum[side], Number(handle.getAttribute('aria-valuemax')));
      layout();
    };
    const reset = () => {
      delete pref.width;
      layout();
      save();
    };
    handle.title = '끌어서 폭 조절 · 두 번 클릭하면 기본 폭으로 복원';
    let drag: { id: number; x: number; width: number } | undefined;
    handle.onpointerdown = (e) => {
      if (e.button !== 0 || !e.isPrimary) return;
      drag = { id: e.pointerId, x: e.clientX, width: widths[side] };
      handle.setPointerCapture(e.pointerId);
      handle.classList.add('dragging');
    };
    handle.onpointermove = (e) => {
      if (drag?.id === e.pointerId) resize(drag.width + (e.clientX - drag.x) * direction);
    };
    handle.onlostpointercapture = () => {
      drag = undefined;
      handle.classList.remove('dragging');
      save();
    };
    handle.ondblclick = reset;
    handle.onkeydown = (e) => {
      if (e.key === 'Home') reset();
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        resize(widths[side] + (e.key === 'ArrowLeft' ? -1 : 1) * direction * (e.shiftKey ? 40 : 10));
        save();
      } else return;
      e.preventDefault();
    };
  }
  layout();
  window.addEventListener('resize', layout);
}
