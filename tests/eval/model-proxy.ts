import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { authHeaders, type EvalModel } from './models';

/**
 * A local proxy between the extension and a model provider, for evals:
 * - the real API key is added here, so it never enters the browser profile;
 * - it answers CORS preflights and drops the extension's Origin header, so a
 *   local Ollama works without OLLAMA_ORIGINS;
 * - it records every request body, so graders can check what the model was
 *   (and wasn't) sent.
 * The extension is pointed at `baseURL`, which keeps the provider's path.
 */
export interface ModelProxy {
  baseURL: string;
  /** Request bodies (parsed JSON) since the last `reset`. */
  requests: unknown[];
  reset(): void;
  close(): Promise<void>;
}

/** Headers that are about this hop, or that the proxy replaces. */
const DROP = new Set([
  'host',
  'origin',
  'referer',
  'connection',
  'content-length',
  'accept-encoding',
  'x-api-key',
  'x-goog-api-key',
  'authorization',
]);

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export async function startModelProxy(model: EvalModel): Promise<ModelProxy> {
  const target = new URL(model.baseURL);
  const requests: unknown[] = [];

  const server = createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', '*');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    try {
      const data = await body(req);
      if (data.length) {
        try {
          requests.push(JSON.parse(data.toString('utf8')));
        } catch {
          requests.push(data.toString('utf8'));
        }
      }
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (!DROP.has(name) && typeof value === 'string') headers[name] = value;
      }
      Object.assign(headers, authHeaders(model));
      const upstream = await fetch(new URL(req.url ?? '/', target.origin), {
        method: req.method ?? 'GET',
        headers,
        ...(data.length ? { body: new Uint8Array(data) } : {}),
      });
      const out: Record<string, string> = {};
      upstream.headers.forEach((value, name) => {
        if (name !== 'content-encoding' && name !== 'content-length') out[name] = value;
      });
      res.writeHead(upstream.status, out);
      if (upstream.body) {
        for await (const chunk of upstream.body) res.write(chunk);
      }
      res.end();
    } catch (error) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Eval proxy: ${String(error)}` } }));
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${port}${target.pathname.replace(/\/+$/, '')}`,
    requests,
    reset: () => {
      requests.length = 0;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
