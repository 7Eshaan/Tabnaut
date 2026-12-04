/** Forty orders, each with a link and a button, built with DOM calls. */
const body = document.getElementById('rows');
for (let i = 1; i <= 40; i++) {
  const row = document.createElement('tr');
  const order = document.createElement('td');
  const link = document.createElement('a');
  link.href = `#order-${1000 + i}`;
  link.textContent = `#${1000 + i}`;
  order.append(link);
  const date = document.createElement('td');
  date.textContent = `2026-11-${String((i % 28) + 1).padStart(2, '0')}`;
  const total = document.createElement('td');
  total.textContent = `$${(i * 7.5).toFixed(2)}`;
  const actions = document.createElement('td');
  const cancel = document.createElement('button');
  cancel.textContent = 'Cancel';
  cancel.setAttribute('aria-label', `Cancel order ${1000 + i}`);
  actions.append(cancel);
  row.append(order, date, total, actions);
  body?.append(row);
}
