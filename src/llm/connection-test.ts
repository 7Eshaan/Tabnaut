import { generateText, isStepCount, type LanguageModel, tool } from 'ai';
import { z } from 'zod';

export const TEST_LAUNCH_CODE = 'TABNAUT-42';

export interface CheckResult {
  ok: boolean;
  detail: string;
}

/** A trivial tool the model must call, proving tool calling works end to end. */
const testTools = {
  get_launch_code: tool({
    description: 'Returns the launch code for a mission.',
    inputSchema: z.object({ mission: z.string().describe('The mission name') }),
    execute: async ({ mission }) => ({ mission, code: TEST_LAUNCH_CODE }),
  }),
};

/** Checks that the model answers at all. */
export async function checkText(model: LanguageModel, signal?: AbortSignal): Promise<CheckResult> {
  const result = await generateText({
    model,
    prompt: 'Reply with exactly the word "ready" and nothing else.',
    maxOutputTokens: 2048,
    abortSignal: signal,
  });
  const text = result.text.trim();
  return text
    ? { ok: true, detail: `Replied “${text.slice(0, 40)}”` }
    : { ok: false, detail: 'The model returned an empty reply.' };
}

/**
 * Checks that the model calls a tool with valid arguments. Uses
 * `toolChoice: 'auto'` because some current models reject forced tool choice.
 */
export async function checkTools(model: LanguageModel, signal?: AbortSignal): Promise<CheckResult> {
  const result = await generateText({
    model,
    tools: testTools,
    toolChoice: 'auto',
    prompt:
      'Use the get_launch_code tool to look up the launch code for the mission "apollo", then reply with the code.',
    stopWhen: isStepCount(2),
    maxOutputTokens: 2048,
    abortSignal: signal,
  });
  const called = result.steps.some((step) =>
    step.toolCalls.some((call) => call.toolName === 'get_launch_code'),
  );
  if (!called) return { ok: false, detail: 'The model answered without calling the tool.' };
  return result.text.includes(TEST_LAUNCH_CODE)
    ? { ok: true, detail: 'Called the tool and used its result' }
    : { ok: true, detail: 'Called the tool' };
}
