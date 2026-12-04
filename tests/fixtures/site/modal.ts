/** Opens a native modal (`?dialog=native`) or an ARIA modal (`?dialog=aria`). */
const kind = new URLSearchParams(location.search).get('dialog');

if (kind === 'native') {
  (document.getElementById('native') as HTMLDialogElement).showModal();
} else if (kind === 'aria') {
  const backdrop = document.createElement('div');
  backdrop.className = 'backdrop';
  const panel = document.createElement('div');
  panel.className = 'panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-labelledby', 'aria-title');
  const title = document.createElement('h2');
  title.id = 'aria-title';
  title.textContent = 'Cookie preferences';
  const text = document.createElement('p');
  text.textContent = 'Choose which cookies we may use.';
  const reject = document.createElement('button');
  reject.textContent = 'Reject all';
  const accept = document.createElement('button');
  accept.textContent = 'Accept all';
  panel.append(title, text, reject, accept);
  backdrop.append(panel);
  document.body.append(backdrop);
}
