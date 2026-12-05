# Changelog

All notable changes to Tabnaut. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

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

[0.1.0]: https://github.com/7Eshaan/Tabnaut/releases/tag/v0.1.0
