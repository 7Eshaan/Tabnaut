# Store listings

What to enter when submitting Tabnaut to the
[Chrome Web Store](https://chrome.google.com/webstore/devconsole) and to
[Firefox Add-ons](https://addons.mozilla.org/developers/). The packages come from `pnpm zip:all`
(or from a GitHub release, which runs the same build): `tabnaut-<version>-chrome.zip`,
`tabnaut-<version>-firefox.zip`, and `tabnaut-<version>-sources.zip` for Mozilla's source review.
The pictures are in [`media/`](../media) (`pnpm media` records them again).

## Both stores

**Name:** Tabnaut

**Summary** (Chrome allows 132 characters; this is 123):

> A browser agent that does tasks on web pages with the AI model you choose, showing every step and
> asking before risky ones.

**Description:**

> Tabnaut is an open-source browser agent. Tell it what you want done on the page you're on, such
> as filling in a form, finding something, or comparing a product across several shops, and it
> works through the page and your tabs the way you would: reading, clicking, typing, choosing
> options and opening tabs. Results come back as an answer, or as a table you can copy or save.
>
> You stay in control:
> • Every step shows in the panel and on the page. Pause, take over or stop at any time.
> • Tabnaut works only on sites you allow, one at a time, or on all sites if you switch that on.
>   Nothing is granted at install.
> • Each task keeps to the sites you give it, starting with the one you're on. A page can't send
>   it anywhere else: other sites are refused without asking.
> • It asks before submitting forms, buying, sending messages, deleting things or changing
>   accounts, and it never types passwords, card numbers or one-time codes. Steps that are hard
>   to undo are marked in red, with the element outlined on the page, and lead with "Don’t
>   allow".
> • Text hidden in pages and instructions planted by websites are treated as data, not commands,
>   and tested on every release.
> • A journal on your device records each task: its steps, what you allowed, what was refused and
>   how it ended. Save it as a file or clear it; it's never sent anywhere.
>
> Save a task that went well as a workflow and run it again with one click. If the page hasn't
> changed, it runs without calling the model; if it has, the model picks up from the step that
> stopped working. On sites that offer tools to AI agents (WebMCP), Tabnaut can use them, with the
> same checks.
>
> Bring your own model: Anthropic, OpenAI, Google, or any OpenAI-compatible server, including
> local models in Ollama or LM Studio. Your key stays in your browser and goes only to that
> provider. There is no Tabnaut server, no account and no analytics.
>
> Keyboard: Alt+Shift+K opens the panel; Escape declines a confirmation or stops a task.
>
> Source code, security model and model test results: https://github.com/7Eshaan/Tabnaut

**Category:** Chrome: *Productivity › Workflow & Planning*. Firefox: *Tabs* and *Other*.

**Homepage / support:** https://github.com/7Eshaan/Tabnaut (issues for support)

**Privacy policy:** https://github.com/7Eshaan/Tabnaut/blob/main/PRIVACY.md

**Pictures:**

| File | Use |
|---|---|
| `media/screenshot-compare.png` | Screenshot 1: comparing a product across three shops, with the result table |
| `media/screenshot-confirm.png` | Screenshot 2: a form submission waiting for the user's OK |
| `media/screenshot-inspector.png` | Screenshot 3: what Tabnaut sees on a page |
| `media/screenshot-settings.png` | Screenshot 4: choosing a model provider |
| `media/promo-tile.png` | Chrome small promo tile (440 × 280) |
| `public/icon/128.png` | Store icon |

The screenshots are 1280 × 800. They show Tabnaut's test pages (served under `.test` names) and
a scripted demo model, so they're repeatable.

## Chrome Web Store: privacy practices

**Single purpose:**

> Tabnaut carries out tasks the user asks for on web pages, using an AI model the user chooses:
> it reads the pages the user allows and acts on them step by step, under the user's control.

**Permission justifications:**

| Permission | Justification |
|---|---|
| `sidePanel` | Tabnaut's interface is a side panel next to the page the user is working on. |
| `storage` | Saves the user's settings, model API key, saved workflows and journal of tasks on the device, and the current conversation in session storage. |
| `tabs` | Reads the current tab's address and title to offer "Allow on this site", to tell the model which page the request is about, and to list and switch between the tabs a task uses. |
| `tabGroups` | Puts the tabs a task opens into one tab group named "Tabnaut", so the user can see and close them together. |
| `scripting` | Injects Tabnaut's bundled page reader into a page the user has allowed, to read it and perform the step the user asked for, and calls the tools that page offers to agents through the WebMCP standard. |
| `debugger` (Chrome) | Lets Tabnaut use real mouse and keyboard input on the page while it carries out a step the user asked for, because many script-heavy sites ignore script-made events, menus open only on a real hover, and drag and drop needs real pointer movement. It also lets a step answer the page's own dialogs (`confirm`, `prompt`), wait for the network requests the step set off, find elements with click handlers, and take a screenshot for models that read images. Tabnaut attaches only to the tabs of a task that is running, on sites the user has allowed, and detaches when the task ends; Chrome shows its debugging bar meanwhile. Chrome can't grant this permission at runtime. The user can turn it off in Settings. |
| Host permission `<all_urls>` (optional) | Requested at runtime for one site at a time, when the user allows it; never at install. Also requested for the address of a model server the user configures, when that server doesn't allow browser requests on its own. All-sites access is requested only when the user turns on "Allow Tabnaut on all sites" in Settings or takes a page screenshot in the inspector, and the switch gives it back. |

**Remote code:** No. All code is in the package. Model replies are treated as data (text, or a
choice among Tabnaut's fixed tools); they're never run as code. When a page offers tools to agents
(WebMCP), Tabnaut calls them with a bundled function injected into that page; the tool is the
site's own code running in its own page, as when a button is clicked. With full control (Chrome),
a fixed script bundled in the package is evaluated in the page through the debugger, to find which
elements have React click handlers; model replies never reach it. Nothing is loaded into the
extension.

**Data usage** (what to tick):

- **Website content:** yes. Text, form fields and links of pages the user allows are sent to the
  model provider the user configured, to carry out the user's request.
- **Personally identifiable information:** yes. Pages and the user's own requests may contain it
  (a name or email typed into a form), and they go to the user's model provider.
- **Authentication information:** yes. The user's API key for their model provider is stored on
  the device and sent only to that provider.
- Everything else (health, financial and payment, personal communications, location, web history,
  user activity): no.

**Certifications:** tick all three. Tabnaut doesn't sell or transfer data to third parties other
than the provider the user chose for the extension's purpose, doesn't use it for anything
unrelated to that purpose, and doesn't use it to determine creditworthiness or for lending.

## Firefox Add-ons

**Data collection:** declared in the manifest (`browser_specific_settings.gecko.data_collection_permissions`):
`websiteContent` is required, since page content goes to the user's model provider. Firefox shows
this when the add-on is installed.

**Source code:** upload `tabnaut-<version>-sources.zip`. The add-on is built with a bundler, so
reviewers need it.

**Notes to reviewer:**

> Build from the sources zip with Node.js 26 (see `.node-version`) and pnpm 12.21.0
> (`corepack enable`, or see `packageManager` in package.json):
>
>     pnpm install --frozen-lockfile
>     pnpm zip:firefox
>
> The add-on is in `.output/tabnaut-<version>-firefox.zip` (unpacked in `.output/firefox-mv3`).
>
> Network: the add-on only contacts the model provider address the user enters in Settings
> (Anthropic, OpenAI, Google, or an OpenAI-compatible server such as a local Ollama), and refuses
> redirects. There is no developer server and no analytics.
>
> To try it without a paid key: install Ollama, run `ollama pull qwen3:8b`, and start it with
> `OLLAMA_ORIGINS="moz-extension://*" OLLAMA_CONTEXT_LENGTH=16384 ollama serve` (Ollama refuses
> extension origins otherwise). In Settings choose "Local or compatible", base URL
> `http://localhost:11434/v1` and model `qwen3:8b`. Open a page, allow the site from the sidebar,
> and ask "What is this page about?".
>
> No remote code: page reading and actions are bundled scripts injected with `scripting`; model
> output is only ever parsed as data.
