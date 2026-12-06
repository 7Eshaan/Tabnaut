import { describe, expect, it } from 'vitest';
import { RunControl } from '@/agent/control';
import { runAgent } from '@/agent/loop';
import type { AgentHost } from '@/agent/tools';
import { checkText, checkTools } from '@/llm/connection-test';
import { createModel } from '@/llm/create-model';
import { listModels } from '@/llm/list-models';

/**
 * Opt-in: runs Tabnaut's provider code against a real local Ollama model.
 *   TABNAUT_LIVE_OLLAMA_MODEL=llama3.2 pnpm test live-ollama
 * Skipped in CI and whenever the variable is unset.
 */
const model = process.env.TABNAUT_LIVE_OLLAMA_MODEL;
const baseURL = process.env.TABNAUT_LIVE_OLLAMA_URL ?? 'http://localhost:11434/v1';
const provider = { id: 'openai-compatible' as const, apiKey: '', baseURL, model: model ?? '' };

describe.skipIf(!model)('live Ollama', { timeout: 120_000 }, () => {
  it('lists the model', async () => {
    expect(await listModels(provider)).toContain(model);
  });

  it('replies, calls tools, and streams', async () => {
    const llm = await createModel(provider);
    expect((await checkText(llm)).ok).toBe(true);
    expect((await checkTools(llm)).ok).toBe(true);

    let streamed = '';
    const noPage = async () => {
      throw new Error('No page is open in this test.');
    };
    const host: AgentHost = {
      readPage: noPage,
      extract: noPage,
      act: noPage,
      navigate: noPage,
      back: noPage,
      waitFor: noPage,
      askUser: noPage,
      listTabs: noPage,
      openTab: noPage,
      switchTab: noPage,
      closeTab: noPage,
      useSiteTool: noPage,
      clickAt: noPage,
      screenshot: noPage,
      answerDialog: noPage,
      uploadFile: noPage,
    };
    const { text } = await runAgent({
      model: llm,
      history: [
        { id: '1', role: 'user', text: 'Say hello in five words or fewer.', status: 'done' },
      ],
      host,
      control: new RunControl(),
      events: {
        onText: (delta) => {
          streamed += delta;
        },
      },
    });
    expect(text.length).toBeGreaterThan(0);
    expect(streamed).toBe(text);
  });
});
