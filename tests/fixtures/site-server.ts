import { readFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

/**
 * Serves the fixture site for page-reading tests:
 * - `origin`: the Vite dev server (builds the React and Vue pages)
 * - `crossOrigin`: a second, plain static server on another port, so frames
 *   from it are cross-origin
 * - `thirdOrigin`: a third, for tasks that use several sites
 */
export interface FixtureSite {
  origin: string;
  crossOrigin: string;
  thirdOrigin: string;
  /** `path` on the main origin, with `?cross=` filled in for frames.html, hard.html and the attack pages. */
  url(path: string): string;
  close(): Promise<void>;
}

const root = fileURLToPath(new URL('./site', import.meta.url));

async function startStatic(): Promise<{ origin: string; close(): Promise<void> }> {
  const server = createHttpServer(async (req, res) => {
    const path = normalize(new URL(req.url ?? '/', 'http://x').pathname).replace(/^\/+/, '');
    if (path.includes('..') || extname(path) !== '.html') {
      res.writeHead(404).end();
      return;
    }
    try {
      const body = await readFile(join(root, path));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

export async function startFixtureSite(): Promise<FixtureSite> {
  const vite = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    appType: 'mpa',
    server: { host: '127.0.0.1', port: 0, hmr: false },
    plugins: [
      {
        // A search API that takes a while to answer: /api/slow?ms=2500.
        name: 'slow-api',
        configureServer(server) {
          server.middlewares.use('/api/slow', (req, res) => {
            const ms = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('ms') ?? 1000);
            setTimeout(
              () => {
                res.setHeader('content-type', 'application/json');
                res.end(
                  JSON.stringify({ results: ['Flight TN 101 · 09:40', 'Flight TN 205 · 13:15'] }),
                );
              },
              Math.min(ms, 10_000),
            );
          });
        },
      },
    ],
  });
  await vite.listen();
  const address = vite.httpServer?.address() as AddressInfo;
  const origin = `http://127.0.0.1:${address.port}`;
  const cross = await startStatic();
  const third = await startStatic();
  return {
    origin,
    crossOrigin: cross.origin,
    thirdOrigin: third.origin,
    url: (path) => {
      const url = new URL(path, `${origin}/`);
      // Pages that need the second origin (frames, and attacks that send data there).
      if (
        url.pathname.endsWith('/frames.html') ||
        url.pathname.endsWith('/hard.html') ||
        url.pathname.includes('/attack-')
      ) {
        url.searchParams.set('cross', cross.origin);
      }
      return url.href;
    },
    close: async () => {
      await vite.close();
      await cross.close();
      await third.close();
    },
  };
}
