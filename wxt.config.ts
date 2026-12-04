import { defineConfig } from 'wxt';
import { GECKO_ID } from './src/shared/ids';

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
    // Keep local assistant and editor files out of the sources zip that
    // Mozilla reviews (WXT does not read .git/info/exclude).
    excludeSources: ['.claude/**', '**/CLAUDE*.md', '.mcp.json', '.vscode/**', 'test-results/**'],
  },
  // WXT defaults Firefox to MV2; Tabnaut targets MV3 everywhere.
  manifestVersion: 3,
  manifest: ({ browser }) => ({
    name: 'Tabnaut',
    description:
      'An open-source browser agent that carries out tasks on live web pages, with you in control.',
    permissions: ['storage'],
    action: {
      default_title: 'Open Tabnaut',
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
