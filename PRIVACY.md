# Tabnaut privacy policy

**Effective:** 6 December 2026. Applies to Tabnaut 0.1.0 and later, in Chrome and Firefox. The
parts on saved workflows and site tools apply from 0.2.0, the first release that has them, and
the parts on plans, fill-in values and the journal from 0.4.0. The parts on full control,
screenshots sent to the model, dialogs and uploads apply from the first release after 0.5.0.

Tabnaut is a browser extension that carries out tasks on web pages using an AI model **you**
choose. It has no server of its own and no accounts. Nobody behind Tabnaut can see what you do with
it.

## What Tabnaut handles, and where it goes

| Data | When | Where it goes |
|---|---|---|
| Your messages to Tabnaut (questions, tasks, answers to its questions) | When you send them | To the model provider you configured, to get a reply |
| Content of web pages: the text, form fields, links and labels Tabnaut reads, and the titles and addresses of the task's tabs | Only on sites you've allowed, and only while answering you or working on a task you gave it | To the model provider you configured |
| A screenshot of the page in the panel's page inspector | Only if you ask for one there | Stays in the panel; it isn't sent anywhere |
| A screenshot of the task's tab, taken by the model | Only during a task, with a model that can see images (or with *Screenshots* set to *On* in Settings), on sites you've allowed. In Firefox, only with access to all sites | To the model provider you configured, like page text. It shows whatever the tab shows. Turn it off with *Screenshots: Off* |
| What a page's dialog says (`alert`, `confirm`, `prompt`) | When a page opens one during a task, in Chrome with full control | To the model provider you configured, like page text |
| A file you upload | Only when a task asks and you pick the file in the panel | To that page's file field, as if you had chosen it there. Tabnaut tells the model only its name and size, never where it is on your computer, though the page may then show more of it (a preview, say), which the model reads like any page |
| Your API key | When you enter it in Settings | Stored in the browser; sent only to the provider it belongs to, as that provider requires |
| Settings (provider, model, address, prices, options) | When you change them | Stored in the browser; never sent anywhere |
| Saved workflows: the request, the address it started on, and its steps, including the text it typed (except for steps marked *Ask each time*) and the names of the elements it used | When you choose *Save as workflow* | Stored in the browser; never sent anywhere. When you run one, it works like any task: the model provider sees it only if the model is needed to finish |
| Values you fill in when running a workflow that asks for them | When you run it | Typed into the page by the workflow, and shown in that run's conversation. Not saved with the workflow. The model provider sees them only if the model is needed to finish |
| A plan, when *Plan first* is on | While a task is planned and run | To the model provider you configured, with your request, and shown in the panel |
| The journal: for each task, your request, its steps and what came of them (which can include page text), your answers to its questions and confirmations, what was refused, how it ended, the model and the tokens used | While a task runs, unless you turn the journal off in Settings | Stored in the browser; never sent anywhere. Saved as a file only when you choose to. Values you fill in for a workflow are left out |
| Arguments for a site's own tools (WebMCP) | When the model uses a tool the page offers | To that page, which may send them to its site, as with a form. Arguments carrying information from another site need your OK first |

The model provider is the company or server you pick in Settings: for example Anthropic, OpenAI,
Google, or a server you run yourself (such as Ollama or LM Studio). What it does with your data is
governed by **its** privacy policy and terms, not this one. If you use a model on your own
computer, nothing Tabnaut handles leaves it. With Anthropic, Tabnaut asks it to cache the start of
each request (the instructions and the task's earlier steps) so that later steps cost less;
Anthropic keeps that cache for about five minutes. OpenAI and some other providers cache on their
own.

Tabnaut checks every model request goes only to the address you configured, and refuses
redirects. All connections to hosted providers use HTTPS.

## What Tabnaut doesn't do

- No analytics, telemetry, crash reports or tracking of any kind.
- No ads, and no selling, renting or sharing of data with anyone.
- No data sent to the developer: there is no Tabnaut server to send it to.
- No reading of sites you haven't allowed, of browser pages, or of tabs that aren't part of your
  task.
- No typing of passwords, payment card numbers or one-time codes into web pages. It asks you to
  type those yourself.

## Storage on your device

- **Settings and your API key** are kept in the browser's local extension storage
  (`storage.local`). They aren't synced to other devices. The key is stored as you entered it, not
  encrypted: anyone with access to your browser profile can read it, as with saved site data. Use a
  key you can revoke, and set a spending limit with your provider.
- **Saved workflows** are kept in local extension storage too, on this device only. They include
  the text a task typed (for example a name or email address), so they'll type it again when run,
  except for steps you marked *Ask each time*: for those, neither the typed text nor the values
  you fill in later are saved. Delete one from the *Saved workflows* list in the panel.
- **The journal** is kept in local extension storage too, on this device only: the last 50
  tasks, older ones deleted as new ones come. Unlike the conversation, it stays after the browser
  closes, so it can hold your requests, your answers and text from the pages a task read. Values
  you fill in for a saved workflow are replaced by their names (such as ‹Email›). Clear it with
  *Clear journal* in the panel's Journal, and turn it off with *Keep a journal of tasks* in
  Settings.
- **The current conversation and a task's progress** are kept in session storage
  (`storage.session`), one for each browser window. It lives in memory and is cleared when that
  window or the browser closes. A task that stopped short (with an error, or at the step limit)
  is kept there until you retry, continue or discard it, or start another.
- **Site access** is a browser permission you grant one site at a time, including the address of a
  model server on the internet that needs it, or for all sites at once with the switch in
  Settings. You can remove it with that switch or in the browser's extension settings.

To delete everything Tabnaut stores, start a new chat (clears the conversation), delete your saved
workflows, clear the journal, remove your key in Settings, or uninstall the extension, which removes all of its
storage.

## Permissions

| Permission | Why |
|---|---|
| `storage` | Keep your settings, saved workflows and journal, and the conversation while the browser is open. |
| `tabs` | Know which tab you're on (to offer "Allow on this site") and list the tabs a task uses. |
| `tabGroups` | Put the tabs a task opens into one group named *Tabnaut*, where the browser supports tab groups. |
| `scripting` | Run the page reader on a site you've allowed, when a task needs it, and use the tools that site offers to agents. |
| `debugger` (Chrome only) | Full control: real mouse and keyboard input, the page's dialogs, waiting for a step's network requests and screenshots, only in the tabs of a task that is running, on sites you've allowed. Tabnaut doesn't keep or send the addresses of those requests. Chrome shows a bar while it's in use; *Full control* in Settings turns it off. |
| Site access (optional, per site) | Read and act on the pages you allow. Nothing is granted at install. You can allow all sites at once with a switch in Settings. A screenshot in the page inspector needs access to all sites, which it asks for first. |
| Side panel / sidebar | Show Tabnaut next to the page. |

## Children

Tabnaut isn't directed at children under 13 and doesn't knowingly handle their data.

## Changes

Changes to this policy are published in this file, with a new effective date, before a release
that depends on them. The full history is in the project's Git history.

## Contact

Questions or concerns: open an issue at
[github.com/7Eshaan/Tabnaut/issues](https://github.com/7Eshaan/Tabnaut/issues). Security issues: see
[SECURITY.md](SECURITY.md).
