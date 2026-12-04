/** 1,500 products, far more than fits in a snapshot budget. */
const list = document.getElementById('products');
const adjectives = ['Classic', 'Compact', 'Deluxe', 'Eco', 'Rugged', 'Smart', 'Travel', 'Ultra'];
const things = ['backpack', 'bottle', 'jacket', 'lamp', 'notebook', 'speaker', 'tent', 'watch'];
for (let i = 0; i < 1500; i++) {
  const item = document.createElement('li');
  const link = document.createElement('a');
  link.href = `#product-${i}`;
  link.textContent = `${adjectives[i % 8]} ${things[(i >> 3) % 8]} ${i}`;
  const price = document.createElement('span');
  price.textContent = ` $${(10 + (i % 90)).toFixed(2)} · ${i % 3 === 0 ? 'In stock' : 'Ships in 2 days'}`;
  const add = document.createElement('button');
  add.textContent = 'Add to cart';
  add.addEventListener('click', () => {
    add.textContent = 'Added';
    add.disabled = true;
  });
  item.append(link, price, add);
  list?.append(item);
}
