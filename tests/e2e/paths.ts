import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export type BuildTarget =
  | 'chrome-mv3-e2e'
  | 'firefox-mv3-e2e'
  | 'chrome-mv3-media'
  | 'chrome-mv3-showcase';

/** Path to a built extension, with a clear error if it has not been built. */
export function builtExtension(target: BuildTarget): string {
  const path = fileURLToPath(new URL(`../../.output/${target}`, import.meta.url));
  if (!existsSync(`${path}/manifest.json`)) {
    throw new Error(`No build at ${path}. Run \`pnpm build:e2e\` (or \`pnpm test:e2e\`) first.`);
  }
  return path;
}

/** A file in tests/fixtures/upload, for tasks where the user picks a file to upload. */
export function uploadPath(name: string): string {
  return fileURLToPath(new URL(`../fixtures/upload/${name}`, import.meta.url));
}
