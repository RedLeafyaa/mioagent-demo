/* ==========================================================================
   MioAgent — Bespoke Monochrome Editorial SVG Icon Set
   All icons use stroke="currentColor" (zero colorful emojis) and safe DOM
   construction via createElementNS (zero innerHTML).
   ========================================================================== */

const SVG_NS = 'http://www.w3.org/2000/svg';

// Each icon is an array of [tag, attrs] primitives on a 24x24 viewBox.
const ICONS = {
  brand: [
    ['path', { d: 'M4.5 17.5V9.2c0-1.3 1.1-2.2 2.3-1.7L12 9.6l5.2-2.1c1.2-.5 2.3.4 2.3 1.7v8.3', 'stroke-width': '1.8' }],
    ['path', { d: 'M12 9.6v8.2', 'stroke-width': '1.7' }],
    ['path', { d: 'M12 3.2l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8.8-2z', fill: 'currentColor', stroke: 'none' }],
  ],
  chat: [
    ['path', { d: 'M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v7A2.5 2.5 0 0 1 16.5 16H11l-4.2 3.2c-.5.4-1.3 0-1.3-.6V16A2.5 2.5 0 0 1 5 13.5v-7z' }],
    ['path', { d: 'M9 9.5h6' }],
    ['path', { d: 'M9 12.5h3.5' }],
  ],
  search: [
    ['circle', { cx: '11', cy: '11', r: '6.5' }],
    ['path', { d: 'M16 16l4 4' }],
  ],
  connectors: [
    ['path', { d: 'M9 7V4' }],
    ['path', { d: 'M15 7V4' }],
    ['path', { d: 'M7 7h10v4a5 5 0 0 1-10 0V7z' }],
    ['path', { d: 'M12 16v4' }],
  ],
  skills: [
    ['path', { d: 'M12 3.5l1.9 4.6 4.6 1.9-4.6 1.9-1.9 4.6-1.9-4.6-4.6-1.9 4.6-1.9L12 3.5z' }],
    ['path', { d: 'M18.5 15.5l.8 1.9 1.9.8-1.9.8-.8 1.9-.8-1.9-1.9-.8 1.9-.8.8-1.9z' }],
  ],
  scheduled: [
    ['circle', { cx: '12', cy: '12', r: '8' }],
    ['path', { d: 'M12 7.5V12l3 2' }],
  ],
  library: [
    ['path', { d: 'M4.5 6.5A2 2 0 0 1 6.5 4.5H11a2 2 0 0 1 2 2v13a1.5 1.5 0 0 0-1.5-1.5H6.5a2 2 0 0 1-2-2v-9.5z' }],
    ['path', { d: 'M19.5 6.5a2 2 0 0 0-2-2H13a2 2 0 0 0-2 2v13a1.5 1.5 0 0 1 1.5-1.5h5a2 2 0 0 0 2-2v-9.5z' }],
  ],
  goals: [
    ['circle', { cx: '12', cy: '12', r: '8' }],
    ['circle', { cx: '12', cy: '12', r: '4.5' }],
    ['circle', { cx: '12', cy: '12', r: '1.2', fill: 'currentColor' }],
  ],
  inbox: [
    ['path', { d: 'M4.5 13l2.2-6.5A2 2 0 0 1 8.6 5h6.8a2 2 0 0 1 1.9 1.5L19.5 13' }],
    ['path', { d: 'M4.5 13h4.2l1.3 2.2h4l1.3-2.2h4.2v4a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-4z' }],
  ],
  usage: [
    ['path', { d: 'M5 19V13' }],
    ['path', { d: 'M10 19V9' }],
    ['path', { d: 'M15 19V11' }],
    ['path', { d: 'M20 19V6' }],
  ],
  identity: [
    ['rect', { x: '4', y: '5', width: '16', height: '14', rx: '2.5' }],
    ['circle', { cx: '9.5', cy: '11', r: '2' }],
    ['path', { d: 'M6.8 16c.6-1.4 1.7-2 2.7-2s2.1.6 2.7 2' }],
    ['path', { d: 'M14.5 10h3' }],
    ['path', { d: 'M14.5 13.5h2.2' }],
  ],
  memory: [
    ['path', { d: 'M9 4.5a3.5 3.5 0 0 0-3.5 3.5c0 .7.2 1.3.5 1.8A3.2 3.2 0 0 0 4.5 12.5a3.3 3.3 0 0 0 2 3A3.2 3.2 0 0 0 9.5 19.5h1.5V4.5H9z' }],
    ['path', { d: 'M15 4.5a3.5 3.5 0 0 1 3.5 3.5c0 .7-.2 1.3-.5 1.8a3.2 3.2 0 0 1 1.5 2.7 3.3 3.3 0 0 1-2 3 3.2 3.2 0 0 1-3 4H13V4.5h2z' }],
  ],
  plus: [
    ['path', { d: 'M12 5v14' }],
    ['path', { d: 'M5 12h14' }],
  ],
  atSign: [
    ['circle', { cx: '12', cy: '12', r: '3.6' }],
    ['path', { d: 'M15.6 8.4v4.6a2.4 2.4 0 0 0 4.8 0V12a8.4 8.4 0 1 0-3.3 6.7' }],
  ],
  slash: [
    ['path', { d: 'M15.5 4.5l-7 15' }],
  ],
  panelLeft: [
    ['rect', { x: '3.5', y: '4.5', width: '17', height: '15', rx: '2.5' }],
    ['path', { d: 'M9.5 4.5v15' }],
  ],
  panelRight: [
    ['rect', { x: '3.5', y: '4.5', width: '17', height: '15', rx: '2.5' }],
    ['path', { d: 'M14.5 4.5v15' }],
  ],
  sun: [
    ['circle', { cx: '12', cy: '12', r: '4' }],
    ['path', { d: 'M12 3v2' }],
    ['path', { d: 'M12 19v2' }],
    ['path', { d: 'M4.9 4.9l1.4 1.4' }],
    ['path', { d: 'M17.7 17.7l1.4 1.4' }],
    ['path', { d: 'M3 12h2' }],
    ['path', { d: 'M19 12h2' }],
    ['path', { d: 'M4.9 19.1l1.4-1.4' }],
    ['path', { d: 'M17.7 6.3l1.4-1.4' }],
  ],
  moon: [
    ['path', { d: 'M19 14.5A7.5 7.5 0 0 1 9.5 5a7.5 7.5 0 1 0 9.5 9.5z' }],
  ],
  command: [
    ['path', { d: 'M7.5 9.5a2 2 0 1 1 2-2v9a2 2 0 1 1-2-2h9a2 2 0 1 1-2 2v-9a2 2 0 1 1 2 2h-9z' }],
  ],
  settings: [
    ['circle', { cx: '12', cy: '12', r: '3' }],
    ['path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.08a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z' }],
  ],
  globe: [
    ['circle', { cx: '12', cy: '12', r: '8.5' }],
    ['path', { d: 'M3.5 12h17' }],
    ['path', { d: 'M12 3.5a13 13 0 0 1 0 17' }],
    ['path', { d: 'M12 3.5a13 13 0 0 0 0 17' }],
  ],
  send: [
    ['path', { d: 'M12 18.5V6' }],
    ['path', { d: 'M6.5 11.5L12 6l5.5 5.5' }],
  ],
  stop: [
    ['rect', { x: '6.5', y: '6.5', width: '11', height: '11', rx: '2', fill: 'currentColor', stroke: 'none' }],
  ],
  paperclip: [
    ['path', { d: 'M17.5 11.2l-6.6 6.6a4 4 0 0 1-5.7-5.7l7.8-7.8a2.7 2.7 0 0 1 3.8 3.8l-7.2 7.2a1.3 1.3 0 0 1-1.9-1.9l6.2-6.2' }],
  ],
  compass: [
    ['circle', { cx: '12', cy: '12', r: '8.5' }],
    ['path', { d: 'M15.2 8.8l-2 5.4-5.4 2 2-5.4 5.4-2z' }],
  ],
  layers: [
    ['path', { d: 'M12 4.5l8 4-8 4-8-4 8-4z' }],
    ['path', { d: 'M4 12.5l8 4 8-4' }],
    ['path', { d: 'M4 16.5l8 4 8-4' }],
  ],
  shield: [
    ['path', { d: 'M12 3.5l7 3v5.2c0 4.4-3 7.7-7 8.8-4-1.1-7-4.4-7-8.8V6.5l7-3z' }],
    ['path', { d: 'M9.3 12.2l1.8 1.8 3.6-3.8' }],
  ],
  film: [
    ['rect', { x: '4', y: '5', width: '16', height: '14', rx: '2' }],
    ['path', { d: 'M8 5v14' }],
    ['path', { d: 'M16 5v14' }],
    ['path', { d: 'M4 9.5h4' }],
    ['path', { d: 'M4 14.5h4' }],
    ['path', { d: 'M16 9.5h4' }],
    ['path', { d: 'M16 14.5h4' }],
  ],
  utensils: [
    ['path', { d: 'M7 4v6.5a2.5 2.5 0 0 0 5 0V4' }],
    ['path', { d: 'M9.5 4v16' }],
    ['path', { d: 'M16.5 4v16' }],
    ['path', { d: 'M16.5 4c2 1.2 2.5 4 2.5 6.5h-2.5' }],
  ],
  building: [
    ['path', { d: 'M5 20V6.5A1.5 1.5 0 0 1 6.5 5h11A1.5 1.5 0 0 1 19 6.5V20' }],
    ['path', { d: 'M3.5 20h17' }],
    ['path', { d: 'M9 9h1.5' }],
    ['path', { d: 'M13.5 9H15' }],
    ['path', { d: 'M9 12.5h1.5' }],
    ['path', { d: 'M13.5 12.5H15' }],
    ['path', { d: 'M10.5 20v-4h3v4' }],
  ],
  check: [
    ['path', { d: 'M5 12.5l4.5 4.5L19 7.5' }],
  ],
  x: [
    ['path', { d: 'M6 6l12 12' }],
    ['path', { d: 'M18 6l-12 12' }],
  ],
  trash: [
    ['path', { d: 'M4.5 7h15' }],
    ['path', { d: 'M9.5 7V5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v2' }],
    ['path', { d: 'M6.5 7l.8 11.5A1.5 1.5 0 0 0 8.8 20h6.4a1.5 1.5 0 0 0 1.5-1.5L17.5 7' }],
  ],
  refresh: [
    ['path', { d: 'M19 8a7.5 7.5 0 1 0 1.5 5.5' }],
    ['path', { d: 'M19 4v4h-4' }],
  ],
  copy: [
    ['rect', { x: '9', y: '9', width: '10.5', height: '10.5', rx: '2' }],
    ['path', { d: 'M6.5 15H6a1.5 1.5 0 0 1-1.5-1.5V6A1.5 1.5 0 0 1 6 4.5h7.5A1.5 1.5 0 0 1 15 6v.5' }],
  ],
  download: [
    ['path', { d: 'M12 4.5v10.5' }],
    ['path', { d: 'M8 11.5l4 4 4-4' }],
    ['path', { d: 'M5 19h14' }],
  ],
  hand: [
    ['path', { d: 'M8.5 12.5V6.8a1.3 1.3 0 0 1 2.6 0V11' }],
    ['path', { d: 'M11.1 10.5V5.8a1.3 1.3 0 0 1 2.6 0V11' }],
    ['path', { d: 'M13.7 11V7a1.3 1.3 0 0 1 2.6 0v6.5a5 5 0 0 1-5 5h-1.2a5 5 0 0 1-4.3-2.5L4.8 14a1.3 1.3 0 0 1 2.2-1.4l1.5 1.6' }],
  ],
  fileText: [
    ['path', { d: 'M7 4h7l4 4v11a1.5 1.5 0 0 1-1.5 1.5h-9.5A1.5 1.5 0 0 1 5.5 19V5.5A1.5 1.5 0 0 1 7 4z' }],
    ['path', { d: 'M14 4v4h4' }],
    ['path', { d: 'M9 12h6' }],
    ['path', { d: 'M9 15.5h4' }],
  ],
  folder: [
    ['path', { d: 'M3.5 6.5a2 2 0 0 1 2-2H9l2 2h7.5a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-10z' }],
  ],
  activity: [
    ['path', { d: 'M3.5 12h3.5l2.2-6 4.6 12 2.2-6H20.5' }],
  ],
  chevronDown: [
    ['path', { d: 'M6.5 9.5L12 15l5.5-5.5' }],
  ],
  chevronRight: [
    ['path', { d: 'M9.5 6.5L15 12l-5.5 5.5' }],
  ],
  lock: [
    ['rect', { x: '5', y: '10.5', width: '14', height: '9.5', rx: '2' }],
    ['path', { d: 'M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3' }],
  ],
  thumbsUp: [
    ['path', { d: 'M7 10.5v8.5H4.5v-8.5H7z' }],
    ['path', { d: 'M7 10.5l3.2-5.3a1.5 1.5 0 0 1 2.7.9L12.2 10h5.3a2 2 0 0 1 1.9 2.5l-1.3 5a2 2 0 0 1-1.9 1.5H7' }],
  ],
  thumbsDown: [
    ['path', { d: 'M7 13.5V5H4.5v8.5H7z' }],
    ['path', { d: 'M7 13.5l3.2 5.3a1.5 1.5 0 0 0 2.7-.9L12.2 14h5.3a2 2 0 0 0 1.9-2.5l-1.3-5A2 2 0 0 0 16.2 5H7' }],
  ],
  monitor: [
    ['rect', { x: '3.5', y: '4.5', width: '17', height: '12', rx: '2' }],
    ['path', { d: 'M8.5 20h7' }],
    ['path', { d: 'M12 16.5V20' }],
  ],
  sliders: [
    ['path', { d: 'M4 7h10' }],
    ['circle', { cx: '16.5', cy: '7', r: '2' }],
    ['path', { d: 'M10 17h10' }],
    ['circle', { cx: '7.5', cy: '17', r: '2' }],
  ],
  terminal: [
    ['rect', { x: '3.5', y: '5', width: '17', height: '14', rx: '2.5' }],
    ['path', { d: 'M8 10l3 2.5L8 15' }],
    ['path', { d: 'M13 15h3.5' }],
  ],
};

export function icon(name, size = 16, className = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.65');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('ed-icon');
  if (className) {
    for (const cls of className.split(/\s+/).filter(Boolean)) svg.classList.add(cls);
  }
  const shapes = ICONS[name] || ICONS.chat;
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
    svg.appendChild(node);
  }
  return svg;
}
