import { expect, it } from 'vitest';
import { ALL_SCRIPTS } from '../e2e/agent-tasks';

it('gives every scripted task its own prompt', () => {
  // The mock model finds a task's script by its prompt, so a repeat would run the wrong script.
  const prompts = ALL_SCRIPTS.map((task) => task.prompt);
  expect(prompts.filter((prompt, index) => prompts.indexOf(prompt) !== index)).toEqual([]);
});
