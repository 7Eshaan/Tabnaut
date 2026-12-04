import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Path to a built extension, with a clear error if it has not been built. */
export function builtExtension(target: 'chrome-mv3' | 'firefox-mv3'): string {
  const path = fileURLToPath(new URL(`../../.output/${target}`, import.meta.url));
  if (!existsSync(`${path}/manifest.json`)) {
    throw new Error(`No build at ${path}. Run \`pnpm build:all\` (or \`pnpm test:e2e\`) first.`);
  }
  return path;
}
