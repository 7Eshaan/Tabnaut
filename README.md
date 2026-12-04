<p align="center">
  <img src="public/icon/128.png" alt="" width="96" height="96">
</p>

<h1 align="center">Tabnaut</h1>

<p align="center">
  An open-source browser agent for <strong>Chrome</strong> and <strong>Firefox</strong>.<br>
  Tell it what you want done in plain language, and it works through your tabs for you,<br>
  showing every step and asking before anything sensitive.
</p>

---

> **Status: Phase 2 (perception).** Tabnaut can read the page you're on, show you exactly what
> it sees, and answer questions about it. It can't click or type yet. See the
> [roadmap](#roadmap).

The name is *tab* + *astronaut*: an agent that explores and navigates your tabs for you.

## What it will do

- Take a goal such as *"find the cheapest direct flight to Goa next Friday"* from a side panel
  (Chrome) or sidebar (Firefox).
- Read the current page and act on it the way a person would: click, type, select, scroll,
  navigate, and switch tabs.
- Work across several pages and tabs, keep track of what it finds, and return summaries, lists or
  tables.
- Stay under your control. Every step shows in a log and on the page, you can pause, stop or take
  over at any time, and it asks before purchases, submissions, messages, deletions, or anything
  involving logins or payment details.
- Work with the model of your choice. You bring your own API key (Anthropic, OpenAI, Google, or an
  OpenAI-compatible server such as Ollama or LM Studio for local models).
- Keep everything local: no backend, no accounts, no telemetry.

## Quick start

**You need:** Node.js 22+ (26 recommended, see `.node-version`), pnpm 12, and Chrome 148+ or
Firefox 140+.

```bash
pnpm install
pnpm dev            # opens Chrome with the extension loaded and hot reload
pnpm dev:firefox    # same for Firefox
```

Click the Tabnaut button in the toolbar to open the panel.

### Connect a model

Open **Settings** from the panel (the gear icon, or the model name in the header) and pick a
provider:

| Provider | What you need |
|---|---|
| Anthropic | An API key from the [Claude Console](https://console.anthropic.com/settings/keys) |
| OpenAI | An API key from the [OpenAI platform](https://platform.openai.com/api-keys) |
| Google | A Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey) |
| Local or compatible | The base URL of any OpenAI-compatible server: Ollama, LM Studio, OpenRouter, and so on |

Choose **Load models** to fetch the provider's model list, pick one, then **Save**. **Test
connection** sends two tiny requests: a plain reply, and a tool call. The agent phases need tool
calling, so a model that fails the second check won't be able to drive the browser later.

**Local models.** Ollama rejects requests from browser extensions unless you allow their origins.
Start it with:

```bash
OLLAMA_ORIGINS="chrome-extension://*,moz-extension://*" ollama serve
```

In LM Studio, turn on CORS in the server settings.

### Read a page

Tabnaut can't read any site until you allow it. Open a page, and the bar above the message box
shows the site with an **Allow on example.com** button. Access is per site, and you can take it
back from the browser's extension settings. Browser pages, local files and the add-on stores are
never readable.

Then ask about the page, for example *"What's on this page?"* or *"Summarise this article"*. The
model reads the page with a tool, and the reply shows which page it read.

To see exactly what the model sees, click **Inspect page** (the scan icon in the header):

- **Elements**: the page's structure, with a numbered ID for every control (link, button or field)
  and its current state.
- **Text**: the main text of the page, extracted by Mozilla's Readability.
- **Show IDs on the page**: draws the numbered boxes over the real page.
- **Labeled screenshot**: a screenshot with the same numbered boxes, for models that can see
  images. Browsers only allow screenshots to extensions with access to all sites, so this button
  asks for that the first time.

To load a production build by hand:

```bash
pnpm build:all
```

- **Chrome:** open `chrome://extensions`, turn on *Developer mode*, choose *Load unpacked*, and
  pick `.output/chrome-mv3`.
- **Firefox:** open `about:debugging#/runtime/this-firefox`, choose *Load Temporary Add-on*, and
  pick `.output/firefox-mv3/manifest.json`.

## Scripts

| Command | What it does |
|---|---|
| `pnpm dev` / `pnpm dev:firefox` | Dev build with hot reload in a fresh browser profile |
| `pnpm build:all` | Production builds in `.output/chrome-mv3` and `.output/firefox-mv3` |
| `pnpm zip:all` | Store-ready zips (plus the sources zip Mozilla asks for) |
| `pnpm lint` / `pnpm lint:fix` | Biome lint and format check |
| `pnpm lint:firefox` | Mozilla's add-on linter on the Firefox build |
| `pnpm check` | Type check, including Svelte components |
| `pnpm test` | Unit tests (Vitest) |
| `pnpm test:e2e` | Builds the e2e variant, then runs the page reader and both extensions in real browsers |
| `pnpm measure:pages` | Measures snapshots of a few live public sites against the token budget (needs the network) |
| `pnpm icons` | Renders `src/assets/icon.svg` into the PNG icon sizes |

Before running the e2e tests the first time, install Playwright's browsers with
`pnpm exec playwright install chromium firefox`. The extension tests for Firefox use your
installed Firefox, and Selenium downloads a matching geckodriver automatically.

The e2e tests need no API keys and cost nothing:

- A mock OpenAI-compatible server on `127.0.0.1` stands in for the model.
- A fixture site, served by Vite, has React and Vue forms, a large table, modal dialogs, open and
  closed shadow roots, same-origin and cross-origin frames, visibility edge cases, an article and
  a very long page.
- `pnpm test:e2e` uses an e2e build (`.output/*-e2e`), which differs from the real one in a single
  way: it may read `127.0.0.1` without asking, because automation can't click a permission prompt.
  In Firefox, the tests also run the real **Allow** flow on another host.

To check the provider layer against a real local model, run the live test with a model you've
pulled in Ollama:

```bash
TABNAUT_LIVE_OLLAMA_MODEL=llama3.2 pnpm test tests/unit/live-ollama.test.ts
```

Tabnaut patches Readability (`patches/`) to replace its two `innerHTML` assignments with DOM
copies and `DOMParser`, so the shipped page reader never parses HTML strings.

`pnpm lint:firefox` reports one warning, `DANGEROUS_EVAL`. It comes from zod's optional JIT
compiler, which builds validators with `new Function`. Tabnaut turns the JIT off with
`z.config({ jitless: true })` because extension pages forbid eval, so that code never runs. The
linter flags it anyway because it only reads the source.

## Project layout

```
src/
  entrypoints/
    background.ts        service worker (Chrome) / event page (Firefox)
    perception.ts        the page reader, injected into pages only on demand
    sidepanel/           the panel UI: Chrome side panel and Firefox sidebar
    options/             the settings page
  background/            background logic, kept free of browser globals so it's testable
  chat/                  chat turns, message types and session storage
  llm/                   model creation, model lists, the network guard, error messages
  perception/            page snapshots: walking the DOM, roles and names, frames, the token
                         budget, readable text and the label overlay
  page/                  the panel side: current tab, site access, injection, screenshots
  platform/              the small amount of browser-specific code
  shared/                provider settings, messaging types and helpers
  ui/                    shared theme and icons
  assets/                source artwork
public/icon/             generated PNG icons
tests/
  unit/                  Vitest
  e2e/                   Playwright (Chromium) and Selenium over WebDriver BiDi (Firefox),
                         plus a mock OpenAI-compatible server
  fixtures/site/         pages the page-reading tests run against
  real-world/            opt-in measurements on live sites
patches/                 a small security patch to Readability
```

## Design decisions and trade-offs

Each choice below comes with its main trade-off.

- **[WXT](https://wxt.dev) for the build.** It builds both browsers' manifests from one source
  tree. In particular it turns one `sidepanel` entrypoint into Chrome's `side_panel` and Firefox's
  `sidebar_action`. *Trade-off:* WXT is still pre-1.0, so its version is pinned exactly.
- **Svelte 5 for the panel.** It produces small bundles and readable components. Svelte's
  `fragments: 'tree'` mode is on, so the panel never writes `innerHTML`, which keeps Mozilla's
  linter clean. *Trade-off:* a smaller ecosystem than React.
- **The agent loop will run in the panel page.** Chrome's service worker and Firefox's event page
  can both be shut down when idle. The panel page stays alive while it's open, and the agent should
  only run while you can see it anyway. Task state is saved after every step so it can resume.
  *Trade-off:* closing the panel pauses the task.
- **Chrome 148+ and Firefox 140+.** From Chrome 148, Chrome supports the promise-based `browser.*`
  namespace that Firefox uses, so no polyfill is needed. *Trade-off:* users on older browsers are
  left out.
- **Honest Firefox data declaration.** Tabnaut has no backend, but page content goes to whichever
  model provider you choose, so the manifest declares `websiteContent` instead of `none`.
- **Real browsers in e2e tests.** Playwright can't load extensions into Firefox, so Firefox runs
  under Selenium over WebDriver BiDi, inside the same Playwright test runner.
- **The [AI SDK](https://ai-sdk.dev) for every provider.** One streaming and tool-calling API
  covers Anthropic, OpenAI, Google and any OpenAI-compatible server. Each provider's package is
  loaded only when you use it. *Trade-off:* a large dependency, and Tabnaut follows the SDK's
  release pace.
- **A network guard around every model request.** Providers get a `fetch` wrapper that only allows
  requests under the configured base URL and refuses redirects, so a key can't be sent anywhere
  else, even by a bug or a compromised dependency. The e2e tests check that the extension's only
  network traffic goes to the configured provider.
- **Keys stay local.** API keys live in `storage.local`, which never syncs across devices. Chat
  history lives in `storage.session`, so it is cleared when the browser closes. *Trade-off:* you
  re-enter keys on each device. For Anthropic, Tabnaut sends the header that allows direct browser
  access, which is safe here because the key is your own.
- **Site access is granted one site at a time.** The extension asks for `tabs` (to show which
  site you're on) and `scripting` at install, but no access to any site. You grant each site from
  the panel through `optional_host_permissions`. *Trade-off:* one extra click per new site, and
  the `tabs` permission's install warning.
- **The page reader is injected only when needed.** It isn't a manifest content script, so it
  never runs on pages you haven't asked about. It lives in the extension's isolated world, where
  page scripts can't see or call it.
- **A compact text snapshot instead of raw HTML or the accessibility tree.** Each control gets a
  line such as `[12] checkbox "Remember me" checked`, alongside headings, text, landmarks, lists,
  table rows and frames. It reads through shadow DOM (closed roots too, through the browsers'
  extension-only APIs), same-origin frames and cross-origin frames, and shows only the contents of
  an open modal dialog. It skips anything hidden, and passwords and card numbers show as
  `(filled, hidden)`.
- **A token budget with on-screen content first.** A snapshot targets 6,000 tokens. What's on
  screen always fits; other content is kept by distance from the screen, so whatever is cut stays
  out of sight. Measured on live sites, from Wikipedia to Amazon, every page fit and took 4 to 68
  ms. *Trade-off:* tokens are estimated at 3.5 characters each, not counted exactly per provider.
- **IDs live in a WeakMap, not the DOM.** Element IDs stay stable across snapshots but are never
  written into the page, so a page can't read or forge them. The panel maps them to page-wide IDs
  across frames.
- **Page content is marked as untrusted.** Tool results are wrapped in a `page_content` block
  that the page can't close early, text that looks like a control line is escaped, and the system
  prompt says page content is information, not instructions. Phase 4 adds the hard guarantees.
- **TypeScript 6, not 7**, because `svelte-check` does not support the TypeScript 7 native compiler
  yet.

## Roadmap

| Phase | Focus | Status |
|---|---|---|
| 0 | Foundations: build, panel, tests, CI | ✅ Done |
| 1 | Model providers and chat | ✅ Done |
| 2 | Perception: reading pages compactly | ✅ Done |
| 3 | Actions and the single-tab agent loop | |
| 4 | Safety hardening and prompt-injection tests | |
| 5 | Multiple tabs and task memory | |
| 6 | Evaluation suite across models and browsers | |
| 7 | Polish and release | |
| 8 | Stretch: saved workflows, planning, WebMCP | |

## Privacy

Tabnaut has no server and collects no analytics. API keys stay in your browser's local extension
storage and are sent only to the provider they belong to. Tabnaut reads only the sites you've
allowed, and only when you ask about a page. Your chat messages and the page content it reads go
to the model provider **you** configured and nowhere else. If you use a local model, nothing
leaves your machine.

## License

[MIT](LICENSE)
