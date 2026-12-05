<script lang="ts">
import { tick } from 'svelte';
import { normalisePlan, PLAN_LIMITS } from '@/agent/plan';
import type { ChatPlan } from '@/chat/types';
import Icon from '@/ui/Icon.svelte';

let {
  plan,
  onrun,
  oncancel,
}: {
  plan: ChatPlan;
  /** Approve the plan, as edited. */
  onrun?: (steps: string[]) => void;
  oncancel?: () => void;
} = $props();

// The review edits a copy; the approved steps go back through `onrun`.
let draft = $state<{ id: string; text: string }[]>([]);
let fields = $state<HTMLTextAreaElement[]>([]);
let started = false;

$effect(() => {
  if (plan.state !== 'review' || started) return;
  started = true;
  draft = plan.steps.map((text) => ({ id: crypto.randomUUID(), text }));
});

const cleaned = $derived(normalisePlan(draft.map((step) => step.text)));

async function addStep() {
  if (draft.length >= PLAN_LIMITS.steps) return;
  draft.push({ id: crypto.randomUUID(), text: '' });
  await tick();
  fields[draft.length - 1]?.focus();
}

async function removeStep(index: number) {
  draft.splice(index, 1);
  await tick();
  fields[Math.min(index, draft.length - 1)]?.focus();
}

function submit(event: SubmitEvent) {
  event.preventDefault();
  if (cleaned.length > 0) onrun?.(cleaned);
}

/** Enter in a step doesn't run the plan: that takes the button. */
function stayInStep(event: KeyboardEvent) {
  if (event.key === 'Enter') event.preventDefault();
}

function word(step: number): string {
  const state = plan.progress?.[step];
  return state === 'done' ? 'Done' : state === 'skipped' ? 'Skipped' : 'Not done yet';
}
</script>

{#if plan.state === 'review'}
  <form class="plan" onsubmit={submit} data-testid="plan-review" aria-label="Review the plan">
    <p class="title">Plan for your review</p>
    <p class="muted">
      Nothing has happened on the page yet. Edit, add or remove steps, then run it. Risky steps
      still ask you first.
    </p>
    <ol class="edit">
      {#each draft as step, index (step.id)}
        <li>
          <label class="visually-hidden" for="plan-step-{step.id}">Step {index + 1}</label>
          <span class="number" aria-hidden="true">{index + 1}</span>
          <textarea
            id="plan-step-{step.id}"
            bind:this={fields[index]}
            bind:value={step.text}
            maxlength={PLAN_LIMITS.step}
            onkeydown={stayInStep}
            data-testid="plan-step"
            rows="1"
          ></textarea>
          <button
            class="icon"
            type="button"
            aria-label="Remove step {index + 1}"
            title="Remove step"
            onclick={() => void removeStep(index)}
          >
            <Icon name="cross" size={15} />
          </button>
        </li>
      {/each}
    </ol>
    {#if draft.length < PLAN_LIMITS.steps}
      <button class="add" type="button" onclick={() => void addStep()}>
        <Icon name="plus" size={15} /> Add a step
      </button>
    {/if}
    <div class="actions">
      <button class="primary" type="submit" disabled={cleaned.length === 0}>Run plan</button>
      <button type="button" onclick={() => oncancel?.()}>Cancel</button>
    </div>
  </form>
{:else}
  <div class="plan" data-testid="plan" data-state={plan.state}>
    <p class="title">{plan.state === 'cancelled' ? 'Plan (not run)' : 'Plan'}</p>
    <ol class="follow">
      {#each plan.steps as step, index (index)}
        <li data-progress={plan.progress?.[index + 1] ?? 'open'}>
          <span class="mark" aria-hidden="true">
            {#if plan.progress?.[index + 1] === 'done'}
              <Icon name="check" size={13} />
            {:else if plan.progress?.[index + 1] === 'skipped'}
              <Icon name="cross" size={13} />
            {:else}
              {index + 1}
            {/if}
          </span>
          <span>
            {#if plan.state !== 'cancelled'}
              <span class="visually-hidden">{word(index + 1)}:</span>
            {/if}
            {step}
          </span>
        </li>
      {/each}
    </ol>
  </div>
{/if}

<style>
.plan {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  margin: var(--s-2) 0;
  padding: var(--s-4);
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--surface);
  box-shadow: var(--card-edge);
}

.title {
  margin: 0;
  font-weight: 500;
}

.muted {
  margin: 0;
  font-size: var(--t-small);
  color: var(--muted);
}

ol {
  margin: 0;
  padding: 0;
  list-style: none;
}

.edit {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  margin-top: var(--s-1);
}

.edit li {
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
}

.edit textarea {
  min-height: 40px;
  resize: none;
  field-sizing: content;
  line-height: 1.4;
}

.edit .number {
  margin-top: 9px;
}

.edit .icon {
  margin-top: 3px;
}

.number,
.mark {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: var(--surface-2);
  color: var(--muted);
  font-size: 12px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

.add {
  align-self: flex-start;
  min-height: 32px;
  padding: 0 var(--s-3);
  border-color: transparent;
  background: transparent;
  color: var(--accent);
}

.actions {
  display: flex;
  gap: var(--s-2);
  margin-top: var(--s-1);
}

.follow {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  font-size: var(--t-small);
  line-height: 1.5;
}

.follow li {
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
}

.follow li[data-progress="done"] .mark {
  background: var(--accent-soft);
  color: var(--accent);
}

.follow li[data-progress="skipped"] {
  color: var(--muted);
}

.follow li[data-progress="skipped"] > span:last-child {
  text-decoration: line-through;
}
</style>
