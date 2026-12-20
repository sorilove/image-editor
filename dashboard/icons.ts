const paths: Record<string, string> = {
  image:
    'M5 3H19Q21 3 21 5V19Q21 21 19 21H5Q3 21 3 19V5Q3 3 5 3ZM3 17L8 12L13 17L17 13L21 17M14 8a1.4 1.4 0 1 0 2.8 0a1.4 1.4 0 1 0-2.8 0',
  pen: 'M4 20l4.8-1L21 6.8 17.2 3 5 15.2 4 20ZM14.5 5.7l3.8 3.8M13 20h8',
  layers: 'M2 7.5L12 2.5 22 7.5 12 12.5 2 7.5ZM2 12l10 5 10-5M2 16.5l10 5 10-5',
  down: 'M6 9l6 6 6-6',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  close: 'M6 6l12 12M18 6L6 18',
  add: 'M12 5v14M5 12h14',
  code: 'M7 7l-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  queue: 'M3 5h2m4 0h12M3 12h2m4 0h12M3 19h2m4 0h9',
  copy: 'M8 10a2 2 0 0 1 2-2h9q2 0 2 2v9q0 2-2 2h-9q-2 0-2-2v-9ZM15 4V3H5Q3 3 3 5V15H4',
  history: 'M3 11a9 9 0 1 1 2 7m-2-13v6h6m3-4v5l3 2',
  folder: 'M3 18V5a1 1 0 0 1 1-1h5l3 3h7a1 1 0 0 1 1 1v2M3 19l3-8h16l-3 9H4a1 1 0 0 1-1-1Z',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
  panelLeft: 'M4 4h16q1 0 1 1v14q0 1-1 1H4q-1 0-1-1V5q0-1 1-1ZM10 4v16M6 8v8',
  panelRight: 'M4 4h16q1 0 1 1v14q0 1-1 1H4q-1 0-1-1V5q0-1 1-1ZM14 4v16M18 8v8',
  save: 'M12 3v12m-5-5 5 5 5-5M4 15v4q0 2 2 2h12q2 0 2-2v-4',
  fullscreen: 'M8 4H4v4m12-4h4v4M4 16v4h4m12-4v4h-4',
  reset: 'M20 12a8 8 0 1 1-2-5l2 2m0-6v6h-6',
  sparkle:
    'M10 4Q11 13 19 14Q11 15 10 23Q9 15 1 14Q9 13 10 4ZM18 1q.5 4.5 5 5-4.5.5-5 5-.5-4.5-5-5 4.5-.5 5-5Z',
  dice: 'M7 3H17Q21 3 21 7V17Q21 21 17 21H7Q3 21 3 17V7Q3 3 7 3ZM8 8h.2m7.8 0h.2M12 12h.2M8 16h.2m7.8 0h.2',
  check: 'M4 12l5 5L20 6',
  compare: 'M12 2v20M8 4H4v16h4m8-16h4v16h-4',
  pair: 'M2 4h8v16H2zM14 4h8v16h-8z',
  slide: 'M8 7l-5 5 5 5M16 7l5 5-5 5',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  upload: 'M12 16V3m-5 5 5-5 5 5M4 15v4q0 2 2 2h12q2 0 2-2v-4',
  mask: 'M3 12a9 9 0 1 1 0 .1M4 16 16 4M7 19 19 7M11 21l10-10',
  info: 'M3 12a9 9 0 1 1 0 .1M12 11v5M12 7.5v.2',
  gallery: 'M3 3h7v7H3ZM14 3h7v7h-7ZM3 14h7v7H3ZM14 14h7v7h-7Z',
  lock: 'M7 10V7a5 5 0 1 1 10 0v3M5 10h14v11H5ZM12 14v3',
};
export function icon(name: string) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(svg.namespaceURI, 'path');
  p.setAttribute('d', paths[name]);
  svg.append(p);
  return svg;
}
export function decorate() {
  document.querySelectorAll<HTMLElement>('[data-i]').forEach((x) => x.replaceChildren(icon(x.dataset.i!)));
}
