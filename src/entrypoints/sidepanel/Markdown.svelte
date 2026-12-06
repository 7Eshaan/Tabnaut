<script lang="ts">
import { type Inline, parseMarkdown } from '@/chat/markdown';

/**
 * A reply, rendered from the safe Markdown subset in `chat/markdown.ts` as
 * DOM nodes (no HTML is ever inserted). Links open in a new tab, without
 * telling the site where they came from.
 */
let { text }: { text: string } = $props();

const blocks = $derived(parseMarkdown(text));
</script>

{#snippet inline(nodes: Inline[])}
  {#each nodes as node, index (index)}
    {#if node.type === 'text'}
      {node.text}
    {:else if node.type === 'code'}
      <code>{node.text}</code>
    {:else if node.type === 'strong'}
      <strong>{@render inline(node.children)}</strong>
    {:else if node.type === 'em'}
      <em>{@render inline(node.children)}</em>
    {:else if node.type === 'link'}
      <a href={node.href} target="_blank" rel="noopener noreferrer"
        >{@render inline(node.children)}</a
      >
    {:else if node.type === 'break'}
      <br>
    {/if}
  {/each}
{/snippet}

<div class="md">
  {#each blocks as block, index (index)}
    {#if block.type === 'paragraph'}
      <p>{@render inline(block.children)}</p>
    {:else if block.type === 'heading'}
      <p class="heading">{@render inline(block.children)}</p>
    {:else if block.type === 'code'}
      <pre><code>{block.text}</code></pre>
    {:else if block.type === 'table'}
      <div class="table">
        <table>
          <thead>
            <tr>
              {#each block.header as cell, at (at)}
                <th scope="col"><span class="cell">{@render inline(cell)}</span></th>
              {/each}
            </tr>
          </thead>
          <tbody>
            {#each block.rows as row, at (at)}
              <tr>
                {#each row as cell, column (column)}
                  <td><span class="cell">{@render inline(cell)}</span></td>
                {/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else if block.ordered}
      <ol start={block.start}>
        {#each block.items as item, at (at)}
          <li>{@render inline(item)}</li>
        {/each}
      </ol>
    {:else}
      <ul>
        {#each block.items as item, at (at)}
          <li>{@render inline(item)}</li>
        {/each}
      </ul>
    {/if}
  {/each}
</div>

<style>
.md {
  overflow-wrap: anywhere;
  text-wrap: pretty;
}

.md > :first-child {
  margin-top: 0;
}

.md > :last-child {
  margin-bottom: 0;
}

p,
ul,
ol,
pre {
  margin: 0 0 var(--s-3);
}

.heading {
  font-weight: 500;
  margin-top: var(--s-4);
}

ul,
ol {
  padding-left: var(--s-5);
}

li + li {
  margin-top: var(--s-1);
}

code {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--surface-2);
}

pre {
  padding: var(--s-2) var(--s-3);
  border-radius: var(--r-sm);
  background: var(--surface-2);
  /* Wrapped, not scrolled: a scrolling box would need to take the focus. */
  white-space: pre-wrap;
}

pre code {
  padding: 0;
  background: none;
}

/* As in ResultTable: words and numbers stay whole, a cell is at most 18rem wide, and a table
   wider than the panel scrolls. */
.table {
  margin: 0 0 var(--s-3);
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
}

table {
  border-collapse: collapse;
  width: 100%;
  font-size: var(--t-small);
  font-variant-numeric: tabular-nums;
}

th,
td {
  padding: var(--s-1) var(--s-2);
  text-align: left;
  vertical-align: top;
  border-bottom: 1px solid var(--border);
  overflow-wrap: break-word;
}

th {
  background: var(--surface-2);
  font-weight: 500;
}

tbody tr:last-child td {
  border-bottom: 0;
}

.cell {
  display: block;
  max-width: 18rem;
}

strong {
  font-weight: 500;
}
</style>
