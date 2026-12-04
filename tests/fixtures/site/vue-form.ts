import { createApp, defineComponent, h, ref } from 'vue';

const SIZES = ['Small', 'Medium', 'Large'];

/** Filters built from custom ARIA widgets, as many Vue apps do. */
const Filters = defineComponent(() => {
  const query = ref('');
  const open = ref(false);
  const size = ref('');
  const inStock = ref(false);
  const price = ref(50);
  const date = ref('');
  const applied = ref('');

  return () =>
    h('main', [
      h('h1', 'Find a jacket'),
      h('div', { role: 'search' }, [
        h('input', {
          type: 'search',
          placeholder: 'Search products',
          value: query.value,
          onInput: (e: Event) => {
            query.value = (e.target as HTMLInputElement).value;
          },
        }),
      ]),
      h('div', { class: 'combo' }, [
        h('span', { id: 'size-label' }, 'Size'),
        h(
          'div',
          {
            role: 'combobox',
            tabindex: 0,
            'aria-labelledby': 'size-label',
            'aria-expanded': String(open.value),
            'aria-controls': 'size-list',
            onClick: () => {
              open.value = !open.value;
            },
          },
          size.value || 'Any size',
        ),
        open.value
          ? h(
              'ul',
              { role: 'listbox', id: 'size-list', 'aria-label': 'Sizes' },
              SIZES.map((s) =>
                h(
                  'li',
                  {
                    role: 'option',
                    'aria-selected': String(size.value === s),
                    onClick: () => {
                      size.value = s;
                      open.value = false;
                    },
                  },
                  s,
                ),
              ),
            )
          : null,
      ]),
      h(
        'button',
        {
          role: 'switch',
          'aria-checked': String(inStock.value),
          onClick: () => {
            inStock.value = !inStock.value;
          },
        },
        'In stock only',
      ),
      h('label', [
        'Price limit',
        h('input', {
          type: 'range',
          min: 0,
          max: 200,
          value: price.value,
          onInput: (e: Event) => {
            price.value = Number((e.target as HTMLInputElement).value);
          },
        }),
      ]),
      h('label', [
        'Delivery date',
        h('input', {
          type: 'date',
          value: date.value,
          onInput: (e: Event) => {
            date.value = (e.target as HTMLInputElement).value;
          },
        }),
      ]),
      h(
        'button',
        {
          type: 'button',
          onClick: () => {
            applied.value = `Showing ${size.value || 'all'} jackets under $${price.value}`;
          },
        },
        'Apply filters',
      ),
      applied.value ? h('p', { role: 'status' }, applied.value) : null,
    ]);
});

createApp(Filters).mount('#app');
