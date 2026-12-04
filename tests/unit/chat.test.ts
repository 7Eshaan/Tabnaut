import { describe, expect, it } from 'vitest';
import { runTurn, SYSTEM_PROMPT, toModelMessages } from '@/chat/run-turn';
import type { ChatMessage } from '@/chat/types';
import { checkText, checkTools, TEST_LAUNCH_CODE } from '@/llm/connection-test';
import { replyModel, textModel, toolCallingModel } from './helpers';

const message = (
  role: ChatMessage['role'],
  text: string,
  status: ChatMessage['status'] = 'done',
) => ({
  id: `${role}-${text}`,
  role,
  text,
  status,
});

describe('runTurn', () => {
  it('streams text pieces and returns the whole reply', async () => {
    const model = textModel('Hello', ', ', 'astronaut');
    const pieces: string[] = [];

    const text = await runTurn({
      model,
      history: [message('user', 'Hi')],
      onText: (delta) => pieces.push(delta),
    });

    expect(text).toBe('Hello, astronaut');
    expect(pieces).toEqual(['Hello', ', ', 'astronaut']);
    const call = model.doStreamCalls[0];
    expect(call?.prompt[0]).toEqual({ role: 'system', content: SYSTEM_PROMPT });
  });

  it('rejects when stopped', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      runTurn({
        model: textModel('never'),
        history: [message('user', 'Hi')],
        signal: controller.signal,
        onText: () => {},
      }),
    ).rejects.toThrow();
  });
});

describe('toModelMessages', () => {
  it('drops failed and empty turns', () => {
    expect(
      toModelMessages([
        message('user', 'one'),
        message('assistant', '', 'error'),
        message('assistant', 'half', 'stopped'),
        message('assistant', 'oops', 'error'),
      ]),
    ).toEqual([
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'half' },
    ]);
  });
});

describe('connection checks', () => {
  it('passes the text check when the model replies', async () => {
    expect(await checkText(replyModel('ready'))).toEqual({ ok: true, detail: 'Replied “ready”' });
  });

  it('fails the text check on an empty reply', async () => {
    expect((await checkText(replyModel('  '))).ok).toBe(false);
  });

  it('passes the tool check when the model calls the tool and uses its result', async () => {
    const result = await checkTools(toolCallingModel('get_launch_code', { mission: 'apollo' }));
    expect(result).toEqual({ ok: true, detail: 'Called the tool and used its result' });
    expect(TEST_LAUNCH_CODE).toBe('TABNAUT-42');
  });

  it('fails the tool check when the model ignores the tool', async () => {
    const result = await checkTools(toolCallingModel('some_other_tool', {}));
    expect(result.ok).toBe(false);
  });
});
