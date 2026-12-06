import { defineConfig } from 'wxt';
import { GECKO_ID } from './src/shared/ids';
import { SHOWCASE_HOSTS } from './tests/showcase/tasks';

// See https://wxt.dev/api/reference/wxt/interfaces/inlineconfig.html
export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-svelte'],
  svelte: {
    vite: {
      compilerOptions: {
        // Build DOM with createElement instead of cloning innerHTML templates.
        // Mozilla's add-on linter flags innerHTML, and avoiding it keeps the
        // panel compatible with Trusted Types.
        fragments: 'tree',
      },
    },
  },
  zip: {
    // Keep local-only files (git-excluded docs, assistant and editor files)
    // out of the sources zip that Mozilla reviews. WXT does not read
    // .git/info/exclude.
    excludeSources: [
      'docs/**',
      '.claude/**',
      '**/CLAUDE*.md',
      '.mcp.json',
      '.vscode/**',
      'test-results/**',
      'playwright-report/**',
      // Local eval runs: traces hold the pages and prompts a model was sent.
      'eval/results/**',
      // The README and store pictures: not part of the build.
      'media/**',
    ],
  },
  // WXT defaults Firefox to MV2; Tabnaut targets MV3 everywhere.
  manifestVersion: 3,
  manifest: ({ browser, mode }) => ({
    name: 'Tabnaut',
    description:
      'An open-source browser agent that carries out tasks on live web pages, with you in control.',
    // `tabs` shows the current tab's address (to offer "Allow on this site")
    // and lists the task's tabs; `scripting` injects the page reader on
    // demand. Page access itself is granted per site at runtime, never at
    // install.
    permissions: [
      'storage',
      'scripting',
      'tabs',
      // Names the "Tabnaut" group that holds the tabs a task opens.
      'tabGroups',
      // Full control (Chrome only, ADR 0031): real input, the page's dialogs,
      // network waits and screenshots, through the debugger. Chrome can't
      // grant `debugger` at runtime, so it's asked for at install; Tabnaut
      // attaches only to a running task's tabs. Firefox has no such API.
      // Media builds record the README's pictures without Chrome's debugging bar.
      ...(browser !== 'firefox' && mode !== 'media' ? ['debugger'] : []),
    ],
    optional_host_permissions: ['<all_urls>'],
    // E2E builds (`--mode e2e`, in .output/*-e2e) can read the local test
    // servers without a permission prompt, which automation can't click.
    ...(mode === 'e2e' ? { host_permissions: ['http://127.0.0.1/*'] } : {}),
    // Eval builds (`--mode eval`, see tests/eval) also read the public pages
    // of the live read-only tasks (LIVE_HOSTS in tests/eval/tasks.ts).
    ...(mode === 'eval'
      ? {
          host_permissions: [
            'http://127.0.0.1/*',
            'https://example.com/*',
            'https://en.wikipedia.org/*',
            'https://www.rfc-editor.org/*',
          ],
        }
      : {}),
    // Media builds (`--mode media`, see tests/media) read the demo sites,
    // which a local proxy serves under readable .test names.
    ...(mode === 'media' ? { host_permissions: ['http://*.test/*'] } : {}),
    // Showcase builds (`--mode showcase`, see tests/showcase) read the
    // public sites of the everyday tasks recorded for the README, as if the
    // user had allowed each one.
    ...(mode === 'showcase'
      ? { host_permissions: SHOWCASE_HOSTS.map((host) => `https://${host}/*`) }
      : {}),
    action: {
      default_title: 'Open Tabnaut',
    },
    // A keyboard shortcut for the panel (changeable in the browser's shortcut
    // settings). Firefox toggles its sidebar directly; Chrome's action opens
    // the side panel.
    commands: {
      [browser === 'firefox' ? '_execute_sidebar_action' : '_execute_action']: {
        suggested_key: { default: 'Alt+Shift+K' },
        description: 'Open Tabnaut',
      },
    },
    // Chrome 148 is the first version with the `browser.*` namespace and
    // promise-returning runtime.onMessage listeners.
    ...(browser === 'firefox'
      ? {
          browser_specific_settings: {
            gecko: {
              id: GECKO_ID,
              // 140 (ESR) is the first release that understands
              // data_collection_permissions. Page content goes to the
              // user's chosen LLM provider, so this declares websiteContent.
              strict_min_version: '140.0',
              data_collection_permissions: {
                required: ['websiteContent'],
              },
            },
            // Android only understands data_collection_permissions from 142.
            gecko_android: { strict_min_version: '142.0' },
          },
        }
      : { minimum_chrome_version: '148' }),
  }),
});
