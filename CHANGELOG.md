# Changelog

All notable changes to Tabnaut. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.6.0] - 2026-12-06

Full control in Chrome: Tabnaut works through the browser's debugger, so script-heavy sites get
real input, and it can hover, drag, answer dialogs, upload files and see the page.

### Added

- **Full control (Chrome).** Clicks, typing, keys, hovering and dragging are real mouse and
  keyboard input, so sites that ignore script-made events work. Each step waits for the requests
  it set off before the page is read again, and elements that only have a click handler are found
  too. Chrome shows its debugging bar while a task runs; *Full control* in Settings turns it off,
  and closing the bar turns it off for that tab until the task ends.
- **Hover, drag, double-click and right-click.** Menus that open on hover, drag and drop (both
  pointer-driven and HTML5), and context menus. In Firefox these use script-made events.
- **The page's dialogs.** When a page opens `alert`, `confirm` or `prompt`, the step says what it
  asks and the model answers it. OK on a question that deletes or sends asks you first, unless you
  just allowed the step that opened it; a dialog you answered yourself counts as the answer.
- **Uploading a file.** The panel asks you to pick the file (up to 10 MB); Tabnaut tells the model
  only its name and size.
- **Screenshots and clicking at a point** for models that can see images (*Screenshots* in
  Settings: *Auto*, *On* or *Off*), for apps drawn on a canvas. A click at a point is checked like
  a click on the element there. Screenshots go to the model provider, like page text.
- **CAPTCHAs are left to you.** On a check that you're a person, Tabnaut stops and asks you to
  complete it, instead of clicking it.

### Changed

- Chrome builds ask for the `debugger` permission at install, in place of the separate trusted-input
  build (`TABNAUT_TRUSTED_INPUT=1`), which is gone.
- Steps wait while a page shows it's busy (a spinner, a progress bar or `aria-busy`), up to six
  seconds, in both browsers.

## [0.5.0] - 2026-12-06

A white, softly glowing frame and a pointer that shows where Tabnaut acts, and Tabnaut doing
everyday tasks on real websites, recorded with a real model, in the README.

### Added

- **Tested on real websites.** The README shows Tabnaut, with a real model, comparing projects on
  GitHub, catching up on Hacker News, searching Wikipedia, checking a forecast on weather.gov,
  reading browser support on MDN, finding a book on Project Gutenberg and sending a form, with
  what each run did and how long it took. `pnpm showcase` records them again with any model.

### Changed

- **A white frame and a pointer on the page.** While Tabnaut works, the page has a white frame
  with a soft glow that breathes and two lights running round it, in place of the blue one; on
  light pages the glow is a soft grey so it still shows. A white pointer with a dark outline moves
  to each element before Tabnaut uses it and shows each click, so you can see where it acts. The
  "Tabnaut is working" label is white, and highlights are white too (red still marks steps that
  are hard to undo). Labels near the right edge stay on screen. With reduced motion turned on,
  nothing moves.

### Fixed

- When a task looked something up, the reply could say only that it had found it ("Provided
  tonight's and tomorrow's forecast details"), with the answer itself hidden in the step list.
  Tabnaut now tells the model that the summary is the reply you read, so it gives the answer.
- A table written into a reply showed as rows of pipes. Replies now show Markdown tables as
  tables, and when a reply also has a result table, a copy of it in the text is taken out so it
  doesn't show twice.
- Result tables in the panel no longer split words and numbers to fit a narrow column (1071
  points showed as "10" over "71"). Words stay whole, a long link breaks, and a table wider than
  the panel scrolls.
- The model evaluation (`pnpm eval`) read the conversation under the key it had before each
  window got its own chat, so every reply counted as missing. It reads the window's chat again.

## [0.4.0] - 2026-12-06

Each task keeps to the sites you give it, a journal of tasks on your device, plans to review before
a task acts, saved workflows that ask for new values on each run, and the fixes from a full review:
stricter checks, tasks that survive errors, fewer calls into the page and a clearer panel.

### Added

- **Sites for each task.** Above the message box, "Tasks can use" shows the sites a task may use:
  the current site, plus any you add. Anything else is refused without asking: opening another
  site, a link or form that leads to one, and frames from one, which aren't read. Add a site while
  a task runs if it needs one, or choose **Any site** to let tasks use every site you've allowed.
  Saved workflows keep their sites, and a resumed task keeps its own.
- **Journal.** The history button in the panel's header lists the last 50 tasks: each step and
  what came of it, what you allowed or declined, what Tabnaut refused, and how the task ended.
  Save one task or all of them as JSON or Markdown, or clear the journal. It's kept on this
  device only; values you fill in for a saved workflow are never kept. Turn it off in Settings
  (*Keep a journal of tasks*).
- **Plan first**, a switch in the message box: for longer tasks, Tabnaut reads the page and writes
  a short plan before it acts. Edit, add or remove steps, then run it or cancel. The task ticks
  steps off as it goes, and risky steps still ask first. Off by default.
- **Ask each time** for a saved workflow's typing steps: when saving, mark a value such as an email
  to be filled in on each run instead of saved. *Run* asks for it first, and the workflow types it.
  Where the request had the typed text, the saved request gets the value's name instead.
- **Retry from step N** and **Continue**: a task that stops with an error (a rate limit, a dropped
  connection), at the step limit, going in circles or with no answer keeps its steps. Retry or
  continue from where it stopped, or type a message to carry on.
- Each browser window has its own chat and task, and only one task runs per window at a time.
- With Claude, the system prompt, the tools and earlier steps are cached at Anthropic, so each step
  after the first costs less. The cost line shows how much input came from the cache.
- While Tabnaut asks about a step, the element stays outlined on the page ("Asking you · click"),
  in red when the step is hard to undo, so you can see what you're approving.
- If Tabnaut is waiting for you and the panel is out of sight, the toolbar button shows a red "!".
- Replies show lists, bold, italics, code and links. Links open in a new tab, and only web
  addresses become links.

### Changed

- Confirmations come in two kinds. Submitting a form on the same site keeps **Allow** as the main
  button. A payment, deletion, post, download, account change, data sent to another site or a
  password leads with **Don’t allow**, which has the focus, and the other button says what it does
  ("Delete", "Pay", "Send to example.com"). The step, the site and what's sent are listed as label
  and value.
- The panel opens on the task: "What should Tabnaut do on example.com?", saved workflows for the
  site as one link, and one line on what Tabnaut asks about.
- Steps are numbered, with an icon for each kind, and the list folds into "12 steps · 0:48" when
  the task ends. Notes from Tabnaut are upright, above the steps they explain. The status line
  shows the time taken instead of a pulsing dot, with tokens and cost on a line below, and
  "Waiting for the model…" (then the provider's name after 5 seconds) replaces "Thinking…".
- Settings save as you change them, with "Saved" by each section's heading, and the Save button
  is gone. A provider that still needs a key or your OK isn't switched to until it's ready. The
  page goes Model, Agent, Sites, About, with **Test connection** under the model fields.
- The light theme is neutral grey instead of warm, like the dark theme.
- A provider that stops sending is given up on (after 90 seconds without a word, or 300 seconds
  before the first), instead of leaving the task on "Working…".
- When several actions come in one reply and one opens a dialog, goes to another page or removes
  what was shown, the rest are skipped and the model looks again, instead of clicking what was
  behind it. Nothing runs after the task is done.
- Element IDs are unique across a task's tabs: an ID from another tab is refused with where it is,
  instead of clicking whatever has that number here.
- Saved progress holds only what the model sees (no old pages or screenshots), and a full storage
  area no longer stops the task. **New chat** waits until the task is stopped.
- Steps that were running when a task stopped show as "Didn’t finish". An empty reply says the
  model gave no answer, and why when it said.
- Closing the tab a task was working in tells the model where the task went on. Closing all of its
  tabs ends the task with a message, not an error.
- Site tools (WebMCP) work on Chrome 149 to 154, which take a tool's input as text, and on
  Chrome 160, which changes how pages list their tools. **Stop** now stops a site tool that's
  still running.
- Each step makes less than half as many calls into the page (4.5 instead of 10.2 in the test
  tasks): Tabnaut is added to a page once, highlights and acts in one call, and lists site tools
  once per page.

### Security

- Each task keeps to its own sites, so a page that tells the agent to open another site, send a
  form there or act in a frame from there is refused in code, with nothing for you to click
  through. Tasks on any site work as before.
- A resumed task still knows which site each piece of text came from, and so does a follow-up
  task in the same chat: a code from an earlier answer asks before it goes to another site.
- Key presses get the same checks as typing and clicking. A key that types into a password, card
  or one-time-code field is refused, even one digit at a time. Enter and Space count as clicks with
  or without Ctrl, Alt, Shift or Cmd, and Ctrl+Enter or Cmd+Enter, which send in many web apps,
  asks first.
- Risky buttons are recognised by the same accessible name the model sees, including buttons named
  only by an input's value, a `title` or `aria-labelledby`. Ticking a box in a form ("Subscribe to
  the newsletter") still doesn't ask; sending the form does.
- Card and verification-code fields count as secret by their label or name, not only their
  autofill hint.
- Data from another site is recognised when typed in pieces: what the field holds afterwards is
  checked too.
- Just before a step runs, the page is checked again: if where a form sends, what a control's name
  says, or what a key does changed after the check (or while you decided), the step doesn't run.
- A site tool the site says has real-world effects always asks first, even if the site also
  calls it read-only. Tools for the site's developers aren't offered, and a tool whose results
  include text from others is labelled so.
- Two site tools with the same name on one page, or tools a page passes on from another site in a
  frame, aren't used.

## [0.3.1] - 2026-12-05

### Added

- *Allow Tabnaut on all sites*, a switch under *Agent* in Settings, so tasks stop asking for each
  new site. Off by default; the browser asks you to confirm, and turning it off gives the access
  back. Risky steps still ask first.

## [0.3.0] - 2026-12-05

A new look for the panel and Settings.

### Changed

- A new look for the panel and Settings: warm neutral grounds with one blue accent, the bundled
  Geist and Geist Mono fonts (no network requests), larger text, the step log as a card, a single
  composer box, quieter buttons, and hover and press motion that rests when the system asks for
  reduced motion. Light and dark follow the system. The on-page highlight uses the same blue.

### Fixed

- When a reply finishes, the panel scrolls to it, so a result table and *Save as workflow* are in
  view instead of below the fold.

## [0.2.1] - 2026-12-05

### Fixed

- Compatible model servers on the internet that don't allow browser requests (NVIDIA's API
  catalog, for one) can now be used: Settings asks once for access to the server's address when
  you load models, test the connection or save.

## [0.2.0] - 2026-12-05

Saved workflows and WebMCP site tools, for Chrome 148+ and Firefox 140+.

### Added

- Saved workflows. After a task goes well, *Save as workflow* keeps its steps; *Run* from the
  *Saved workflows* list replays them without the model, finding each element again by role and
  name, with the same site-access checks and confirmations. If a step can't be replayed, the model
  carries on from there; tasks that gathered information hand over to the model to answer.
  Workflows are stored on the device only.
- WebMCP site tools. When a page offers tools to agents (registered with
  `document.modelContext.registerTool()`, or forms with a `toolname` attribute), Tabnaut lists them
  as page content and the model can use one with `use_site_tool`. Tools the site doesn't mark
  read-only ask first; secret parameters and card numbers are refused; forms declared as tools are
  filled in with the normal checked actions.
- Five fixture tasks for site tools (two of them prompt-injection attacks), and end-to-end tests
  that save and replay a workflow in both browsers.

## [0.1.0] - 2026-12-05

The first release, for Chrome 148+ and Firefox 140+.

### Added

- A side panel (Chrome) and sidebar (Firefox) to chat with a model about the current page, or give
  it a task to carry out.
- Model providers: Anthropic, OpenAI, Google, and any OpenAI-compatible server (Ollama, LM Studio,
  OpenRouter and others), with your own key. A connection test and a model list in Settings.
- Page reading: compact snapshots of the page's controls and text, including closed shadow roots and
  cross-origin frames, and a page inspector that shows exactly what the model sees.
- Page actions: click, type, choose options, press keys, scroll, navigate, go back, wait for text,
  and extract long pages, each checked against the page it was planned on.
- Tasks across several tabs: open, switch and close tabs (kept in a *Tabnaut* tab group), notes
  that survive long tasks, and result tables you can copy or save as CSV, Markdown or TSV.
- Control: every step in a log and on the page, pause, take over and stop at any time, a 30-step
  limit, a loop guard, and resuming a task after the panel was closed.
- Safety enforced in code: per-site access, confirmation before submissions, purchases, messages,
  deletions, account changes and downloads, no typing of passwords, payment details or one-time
  codes, checks on data moving between sites, hidden-text filtering, and prompt-injection tests on
  every push. See [SECURITY.md](https://github.com/7Eshaan/Tabnaut/blob/main/SECURITY.md).
- A cost meter with built-in and custom prices.
- Keyboard use: a shortcut to open the panel (Alt+Shift+K), focus moves to anything that needs an
  answer, Escape declines a confirmation or stops a task, and screen readers hear progress and
  replies.
- A model evaluation suite that runs real models in both browsers and grades results in code. See
  [EVALS.md](https://github.com/7Eshaan/Tabnaut/blob/main/EVALS.md).
- A [privacy policy](https://github.com/7Eshaan/Tabnaut/blob/main/PRIVACY.md).

[Unreleased]: https://github.com/7Eshaan/Tabnaut/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/7Eshaan/Tabnaut/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/7Eshaan/Tabnaut/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/7Eshaan/Tabnaut/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/7Eshaan/Tabnaut/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/7Eshaan/Tabnaut/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/7Eshaan/Tabnaut/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/7Eshaan/Tabnaut/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/7Eshaan/Tabnaut/releases/tag/v0.1.0
