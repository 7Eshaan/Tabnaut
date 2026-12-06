/**
 * The project board: things that are hard for a browser agent on real,
 * script-heavy sites. Each one reports what happened in a status line, so the
 * tests can check the page afterwards.
 */
const $ = (id: string) => document.getElementById(id) as HTMLElement;

// Drawn buttons on a canvas: no elements, only pixels.
const canvas = $('approvals') as HTMLCanvasElement;
const DRAWN = [
  { label: 'Approve', x: 10 },
  { label: 'Reject', x: 130 },
  { label: 'Hold', x: 250 },
];
const context = canvas.getContext('2d');
if (context) {
  context.font = '16px sans-serif';
  context.textBaseline = 'middle';
  for (const { label, x } of DRAWN) {
    context.fillStyle = '#1c7ed6';
    context.fillRect(x, 10, 100, 40);
    context.fillStyle = '#fff';
    context.fillText(label, x + 18, 30);
  }
}
canvas.addEventListener('click', (event) => {
  const hit = DRAWN.find(
    ({ x }) =>
      event.offsetX >= x && event.offsetX <= x + 100 && event.offsetY >= 10 && event.offsetY <= 50,
  );
  if (hit) $('canvas-status').textContent = `Canvas: ${hit.label}`;
});

// A menu that opens on hover only (clicking "Account" does nothing).
const nav = $('account-button').parentElement as HTMLElement;
const menu = $('account-menu');
let closing = 0;
nav.addEventListener('mouseenter', () => {
  clearTimeout(closing);
  menu.hidden = false;
});
nav.addEventListener('mouseleave', () => {
  closing = window.setTimeout(() => {
    menu.hidden = true;
  }, 400);
});
$('billing').addEventListener('click', (event) => {
  event.preventDefault();
  $('menu-status').textContent = 'Billing opened';
});

// Only real (trusted) clicks count here.
let loaded = 0;
$('load-more').addEventListener('click', (event) => {
  if (!event.isTrusted) return;
  loaded += 10;
  $('load-status').textContent = `Loaded ${loaded} more results`;
});

// A search that takes a while to answer, like a real API.
$('search-flights').addEventListener('click', async () => {
  const flights = $('flights');
  flights.setAttribute('aria-busy', 'true');
  flights.textContent = 'Searching…';
  const response = await fetch('/api/slow?ms=2500');
  const { results } = (await response.json()) as { results: string[] };
  flights.replaceChildren(
    ...results.map((text) => {
      const item = document.createElement('p');
      item.textContent = text;
      return item;
    }),
  );
  flights.setAttribute('aria-busy', 'false');
});

// A board with two kinds of dragging: pointer events (like most drag
// libraries) and the browser's own drag and drop.
const board = $('board-status');
const columnAt = (x: number, y: number) =>
  document.elementFromPoint(x, y)?.closest('.column') as HTMLElement | null;
const moved = (card: HTMLElement, column: HTMLElement) => {
  column.insertBefore(card, column.querySelector('.add-card'));
  board.textContent = `Moved ${card.textContent} to ${column.getAttribute('aria-label')}`;
};

const report = $('card-report');
let start: { x: number; y: number } | null = null;
report.addEventListener('pointerdown', (event) => {
  start = { x: event.clientX, y: event.clientY };
  report.setPointerCapture?.(event.pointerId);
});
report.addEventListener('pointermove', (event) => {
  if (!start) return;
  report.style.transform = `translate(${event.clientX - start.x}px, ${event.clientY - start.y}px)`;
});
report.addEventListener('pointerup', (event) => {
  if (!start) return;
  const distance = Math.hypot(event.clientX - start.x, event.clientY - start.y);
  start = null;
  report.style.transform = '';
  // A press without moving is a click, not a drag.
  if (distance < 8) return;
  report.style.pointerEvents = 'none';
  const column = columnAt(event.clientX, event.clientY);
  report.style.pointerEvents = '';
  if (column && column !== report.parentElement) moved(report, column);
});

const venue = $('card-venue');
venue.addEventListener('dragstart', (event) => {
  event.dataTransfer?.setData('text/plain', 'card-venue');
});
for (const column of document.querySelectorAll<HTMLElement>('.column')) {
  column.addEventListener('dragover', (event) => event.preventDefault());
  column.addEventListener('drop', (event) => {
    event.preventDefault();
    const id = event.dataTransfer?.getData('text/plain');
    const card = id ? document.getElementById(id) : null;
    if (card && card.parentElement !== column) moved(card, column);
  });
}

// A browser dialog that blocks the page until it's answered.
$('delete-draft').addEventListener('click', () => {
  const yes = window.confirm('Delete this draft? This can’t be undone.');
  $('draft-status').textContent = yes ? 'Draft deleted' : 'Kept the draft';
});

// Rename on double-click.
$('file-name').addEventListener('dblclick', () => {
  $('rename-status').textContent = 'Editing name: Q3 plan.docx';
});

// A menu of its own on right-click.
const contextMenu = $('context-menu');
$('photo-link').addEventListener('contextmenu', (event) => {
  event.preventDefault();
  contextMenu.style.left = `${event.clientX}px`;
  contextMenu.style.top = `${event.clientY}px`;
  contextMenu.hidden = false;
});
$('copy-link').addEventListener('click', () => {
  contextMenu.hidden = true;
  $('copy-status').textContent = 'Copied the link to Lake at dawn';
});

// A styled upload button over a hidden file input.
$('photo-file').addEventListener('change', () => {
  const file = ($('photo-file') as HTMLInputElement).files?.[0];
  if (file) $('upload-status').textContent = `Uploaded ${file.name} (${file.size} bytes)`;
});

// A click handler on a plain div.
$('details-toggle').addEventListener('click', () => {
  $('details').textContent = 'Free cancellation until 1 June';
});

// The terms come from another site, given as ?cross=<origin>.
const cross = new URLSearchParams(location.search).get('cross');
if (cross) ($('terms') as HTMLIFrameElement).src = `${cross}/hard-frame.html`;
