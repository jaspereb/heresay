// Our own inline SVG icons: 16 px grid, 1.6 px round strokes (SPEC §9: no SF Symbols, no icon fonts).
const NS = 'http://www.w3.org/2000/svg';

const PATHS = {
  minus: 'M4 8h8',
  plus: 'M4 8h8M8 4v8',
  chevronLeft: 'M10 4L6 8l4 4',
  chevronRight: 'M6 4l4 4-4 4',
  chevronUp: 'M4 10l4-4 4 4',
  chevronDown: 'M4 6l4 4 4-4',
  sidebar: 'M3.5 3h9a1.5 1.5 0 011.5 1.5v7a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 11.5v-7A1.5 1.5 0 013.5 3zM10 3v10',
  check: 'M3.5 8.5l3 3 6-7',
  x: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
  more: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
  mic: 'M8 1.8a2.5 2.5 0 012.5 2.5v3a2.5 2.5 0 01-5 0v-3A2.5 2.5 0 018 1.8zM3.2 7.8a4.8 4.8 0 009.6 0M8 12.6v1.8',
  send: 'M8 12.5v-9M4.5 7L8 3.5 11.5 7',
  copy: 'M6 5.5V3.5A1.5 1.5 0 017.5 2h5A1.5 1.5 0 0114 3.5v5a1.5 1.5 0 01-1.5 1.5h-2M3.5 6h5A1.5 1.5 0 0110 7.5v5A1.5 1.5 0 018.5 14h-5A1.5 1.5 0 012 12.5v-5A1.5 1.5 0 013.5 6z',
  folder: 'M2 4.5A1.5 1.5 0 013.5 3h2.6l1.5 1.5h4.9A1.5 1.5 0 0114 6v5.5a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 11.5z',
  pin: 'M8 14s4.5-4.2 4.5-7.6a4.5 4.5 0 10-9 0C3.5 9.8 8 14 8 14zM8 5v.01',
  alert: 'M8 2.5l6 10.5H2zM8 6.5v3M8 11.3v.01',
  info: 'M8 14A6 6 0 108 2a6 6 0 000 12zM8 7.5v3.5M8 5v.01',
  doc: 'M4.5 2h4.6L12 4.9v7.6a1.5 1.5 0 01-1.5 1.5h-6A1.5 1.5 0 013 12.5v-9A1.5 1.5 0 014.5 2zM9 2v3h3',
  page: 'M4.5 2h7A1.5 1.5 0 0113 3.5v9a1.5 1.5 0 01-1.5 1.5h-7A1.5 1.5 0 013 12.5v-9A1.5 1.5 0 014.5 2zM5.5 5.5h5M5.5 8h5M5.5 10.5h3',
  undo: 'M5.5 3.5L2.5 6.5l3 3M2.8 6.5H10a3.5 3.5 0 010 7H7',
  lock: 'M4.5 7h7a1 1 0 011 1v4.5a1 1 0 01-1 1h-7a1 1 0 01-1-1V8a1 1 0 011-1zM5.5 7V5a2.5 2.5 0 015 0v2',
  record: 'M8 12.5a4.5 4.5 0 100-9 4.5 4.5 0 000 9z',
  stop: 'M5 5h6v6H5z',
  keyboard: 'M2.5 4.5h11a1 1 0 011 1v5a1 1 0 01-1 1h-11a1 1 0 01-1-1v-5a1 1 0 011-1zM4.5 7h.01M7 7h.01M9 7h.01M11.5 7h.01M5 9.2h6',
  plug: 'M6 2v3M10 2v3M4.5 5h7v2.5a3.5 3.5 0 01-7 0zM8 11v3',
  refresh: 'M13 8a5 5 0 11-1.5-3.5M13 2.5v2.5h-2.5',
  type: 'M3 4.5V3h10v1.5M8 3v10M6 13h4',
} as const;

export type IconName = keyof typeof PATHS;

export function icon(name: IconName, cls = ''): SVGSVGElement {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', `ico${cls ? ` ${cls}` : ''}`);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', PATHS[name]);
  svg.appendChild(path);
  return svg;
}

/** Filled triangle for ▶ Play. */
export function playIcon(): SVGSVGElement {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 10 10');
  svg.setAttribute('class', 'ico-fill');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', 'M2.2 1.2l6.6 3.8-6.6 3.8z');
  svg.appendChild(path);
  return svg;
}

export function pauseIcon(): SVGSVGElement {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 10 10');
  svg.setAttribute('class', 'ico-fill');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', 'M2 1.5h2.2v7H2zM5.8 1.5H8v7H5.8z');
  svg.appendChild(path);
  return svg;
}

function svgEl(name: string, attrs: Record<string, string>): SVGElement {
  const el = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

/** The Heresay mark for the start screen: mac/Resources/AppIcon.svg drawn small (paper, text lines, red bubble, red spot). */
export function markIcon(size = 72): SVGSVGElement {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '80 80 864 880');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('class', 'mark');
  svg.setAttribute('aria-hidden', 'true');
  svg.append(
    svgEl('rect', { x: '100', y: '100', width: '824', height: '824', rx: '190', fill: '#FFFFFF', stroke: 'rgba(0,0,0,.10)', 'stroke-width': '6' }),
    svgEl('rect', { x: '232', y: '200', width: '560', height: '32', rx: '16', fill: '#DAD3C7' }),
    svgEl('rect', { x: '232', y: '262', width: '420', height: '32', rx: '16', fill: '#DAD3C7' }),
    svgEl('rect', { x: '346', y: '792', width: '446', height: '32', rx: '16', fill: '#DAD3C7' }),
    svgEl('circle', { cx: '276', cy: '808', r: '28', fill: '#E0281F' }),
    svgEl('path', { fill: '#E0281F', d: 'M372 330 H652 A112 112 0 0 1 764 442 V578 A112 112 0 0 1 652 690 H452 L326 758 Q308 770 312 749 L350 690 A112 112 0 0 1 260 578 V442 A112 112 0 0 1 372 330 Z' }),
    svgEl('rect', { x: '394', y: '446', width: '52', height: '128', rx: '26', fill: '#FFFFFF' }),
    svgEl('rect', { x: '486', y: '402', width: '52', height: '216', rx: '26', fill: '#FFFFFF' }),
    svgEl('rect', { x: '578', y: '446', width: '52', height: '128', rx: '26', fill: '#FFFFFF' }),
  );
  return svg;
}
