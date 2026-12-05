import { APICallError } from 'ai';
import { describe, expect, it } from 'vitest';
import { describeError } from '@/llm/errors';
import { BlockedRequestError } from '@/llm/network-guard';

const apiError = (statusCode: number | undefined, responseBody?: string) =>
  new APICallError({
    message: 'failed',
    url: 'https://api.example.com/v1/x',
    requestBodyValues: {},
    statusCode,
    responseBody,
  });

const local = { id: 'openai-compatible' as const, baseURL: 'http://localhost:11434/v1' };

describe('describeError', () => {
  it('explains common HTTP failures', () => {
    expect(describeError(apiError(401))).toMatch(/API key/);
    expect(describeError(apiError(404))).toMatch(/model/);
    expect(describeError(apiError(429))).toMatch(/rate-limiting/);
    expect(describeError(apiError(503))).toMatch(/server error/);
  });

  it('surfaces the provider message for other statuses', () => {
    expect(describeError(apiError(400, '{"error":{"message":"bad model"}}'))).toBe(
      'The provider returned HTTP 400: bad model',
    );
  });

  it('gives local-server advice when the network fails', () => {
    expect(describeError(new TypeError('Failed to fetch'), local)).toMatch(/OLLAMA_ORIGINS/);
  });

  it('points to the access prompt for a compatible provider on the internet', () => {
    const remote = {
      id: 'openai-compatible' as const,
      baseURL: 'https://integrate.api.nvidia.com/v1',
    };
    expect(describeError(new TypeError('Failed to fetch'), remote)).toMatch(
      /Couldn't reach integrate\.api\.nvidia\.com\..*Test connection, then Allow/,
    );
  });

  it('passes the guard message through', () => {
    expect(describeError(new BlockedRequestError('https://evil.test/'))).toMatch(/Blocked/);
  });
});
