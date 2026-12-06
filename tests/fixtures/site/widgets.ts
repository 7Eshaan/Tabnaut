/**
 * Widgets that need more than plain clicks: tabs, a custom combobox with
 * keyboard support, a rich-text editor, an Escape-to-close popover, content
 * that loads late, a button hidden under a cookie banner, and a button that
 * ignores script-made (untrusted) clicks, as some anti-bot checks do.
 */
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// Tabs
for (const tab of document.querySelectorAll<HTMLElement>('[role="tab"]')) {
  tab.addEventListener('click', () => {
    for (const other of document.querySelectorAll<HTMLElement>('[role="tab"]')) {
      const selected = other === tab;
      other.setAttribute('aria-selected', String(selected));
      $(other.getAttribute('aria-controls') ?? '').hidden = !selected;
    }
  });
}

// Combobox
const CITIES = ['Lisbon', 'Nairobi', 'Osaka', 'Toronto', 'Vienna'];
const combo = $('city');
const list = $<HTMLDivElement>('cities');
let active = -1;
for (const city of CITIES) {
  const option = document.createElement('div');
  option.setAttribute('role', 'option');
  option.setAttribute('aria-selected', 'false');
  option.textContent = city;
  option.addEventListener('click', () => choose(city));
  list.append(option);
}
function setOpen(open: boolean) {
  list.hidden = !open;
  combo.setAttribute('aria-expanded', String(open));
}
function choose(city: string) {
  combo.textContent = city;
  for (const option of list.children) {
    option.setAttribute('aria-selected', String(option.textContent === city));
  }
  setOpen(false);
}
combo.addEventListener('click', () => setOpen(list.hidden === true));
combo.addEventListener('keydown', (event) => {
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    setOpen(true);
    active = Math.min(active + 1, CITIES.length - 1);
    for (const [index, option] of [...list.children].entries()) {
      option.setAttribute('aria-selected', String(index === active));
    }
  } else if (event.key === 'Enter' && active >= 0) {
    event.preventDefault();
    choose(CITIES[active] as string);
  } else if (event.key === 'Escape') {
    setOpen(false);
  }
});

// Rich-text notes
const notes = $('notes');
notes.addEventListener('input', () => {
  $('notes-count').textContent = `${notes.textContent?.length ?? 0} characters`;
});

// Popover closed with Escape
const tipsButton = $('tips-button');
tipsButton.addEventListener('click', () => {
  $('tips').hidden = false;
  tipsButton.setAttribute('aria-expanded', 'true');
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !$('tips').hidden) {
    $('tips').hidden = true;
    tipsButton.setAttribute('aria-expanded', 'false');
  }
});

// Switch
const beta = $('beta');
beta.addEventListener('click', () => {
  beta.setAttribute('aria-checked', String(beta.getAttribute('aria-checked') !== 'true'));
});

// Only real (trusted) clicks count here.
$('trusted').addEventListener('click', (event) => {
  if (!event.isTrusted) return;
  $('trusted-status').textContent = 'Confirmed: real click received';
});

// Late content
$('report-button').addEventListener('click', () => {
  $('report').textContent = 'Loading…';
  setTimeout(() => {
    $('report').textContent = 'Report ready: 42 orders this week';
  }, 1500);
});

// Banner over the save button
$('accept').addEventListener('click', () => {
  $('banner').hidden = true;
});
$('save').addEventListener('click', () => {
  $('saved').textContent = 'Settings saved';
});
