<script lang="ts">
import type { ResultTable } from '@/agent/tools';
import { exportName, toCsv, toMarkdown, toTsv } from '@/chat/export';
import { saveTextFile } from '@/ui/download';
import Icon from '@/ui/Icon.svelte';

/**
 * A task's structured results: a table the user can copy into a spreadsheet
 * (as tab-separated text) or save as CSV or Markdown. Everything stays local;
 * files are made in the panel, so no download permission is needed.
 */
let { table, task }: { table: ResultTable; task: string } = $props();

let copied = $state(false);

async function copy() {
  await navigator.clipboard.writeText(toTsv(table));
  copied = true;
  setTimeout(() => (copied = false), 1500);
}

function save(kind: 'csv' | 'md') {
  const text = kind === 'csv' ? toCsv(table) : toMarkdown(table);
  const type = kind === 'csv' ? 'text/csv' : 'text/markdown';
  saveTextFile(text, type, exportName(task, kind));
}
</script>

<figure class="results" data-testid="result-table">
  <div class="scroll">
    <table>
      <thead>
        <tr>
          {#each table.columns as column, index (index)}
            <th scope="col">{column}</th>
          {/each}
        </tr>
      </thead>
      <tbody>
        {#each table.rows as row, index (index)}
          <tr>
            {#each row as cell, at (at)}
              <td><span class="cell">{cell}</span></td>
            {/each}
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
  <figcaption class="actions">
    <span class="count">{table.rows.length} {table.rows.length === 1 ? 'row' : 'rows'}</span>
    <button type="button" onclick={copy} title="Copy as tab-separated text, for spreadsheets">
      <Icon name={copied ? 'check' : 'copy'} size={14} />
      {copied ? 'Copied' : 'Copy'}
    </button>
    <button type="button" onclick={() => save('csv')} title="Save as a CSV file">
      <Icon name="download" size={14} />
      CSV
    </button>
    <button type="button" onclick={() => save('md')} title="Save as a Markdown file">
      <Icon name="download" size={14} />
      Markdown
    </button>
  </figcaption>
</figure>

<style>
.results {
  margin: var(--s-3) 0 0;
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  overflow: hidden;
  background: var(--surface);
  box-shadow: var(--card-edge);
}

.scroll {
  overflow-x: auto;
  max-height: 320px;
}

table {
  border-collapse: collapse;
  width: 100%;
  font-size: var(--t-small);
  font-variant-numeric: tabular-nums;
}

/*
 * Words and numbers stay whole ("anywhere" would let a narrow column split
 * 1071 into 10 and 71). A cell is at most 18rem wide, so a long link breaks
 * there, and a table wider than the panel scrolls.
 */
th,
td {
  padding: var(--s-2);
  text-align: left;
  vertical-align: top;
  border-bottom: 1px solid var(--border);
  overflow-wrap: break-word;
}

th:first-child,
td:first-child {
  padding-left: var(--s-3);
}

th:last-child,
td:last-child {
  padding-right: var(--s-3);
}

.cell {
  display: block;
  max-width: 18rem;
}

th {
  position: sticky;
  top: 0;
  background: var(--surface-2);
  font-weight: 500;
}

tbody tr:last-child td {
  border-bottom: 0;
}

.actions {
  display: flex;
  align-items: center;
  gap: var(--s-1);
  padding: var(--s-2) var(--s-2) var(--s-2) var(--s-3);
  border-top: 1px solid var(--border);
  font-size: var(--t-small);
}

.count {
  margin-right: auto;
  color: var(--muted);
}

.actions button {
  min-height: 30px;
  padding: 0 var(--s-3);
  font-size: var(--t-small);
}
</style>
