/**
 * Everyday tasks on real, public websites, run with a real model by
 * `pnpm showcase` (see `record.ts`). They need no account, change nothing that
 * matters (the one form goes to httpbin.org, a public service for testing
 * HTTP requests, which only echoes what it gets), and are what people use a
 * browser agent for: comparing things, catching up on news, looking things
 * up, and filling in a form.
 *
 * The answers change over time (stars, stories, forecasts), so each check
 * looks for what a correct answer must contain, not for exact values.
 */

export interface ShowcaseCheck {
  /** Patterns the final reply (with any result table) must all match. */
  reply?: RegExp[];
  /** The result table needs at least this many rows. */
  rows?: number;
  /**
   * The result table's column whose header matches `column` lists the first
   * items on the start page (the elements matching the selector `items`), in
   * order, as the page was when the task started or when it ended (a ranking
   * can change while the task runs).
   */
  top?: { column: RegExp; items: string };
  /** Patterns the task's last tab must show afterwards. */
  page?: RegExp[];
  /** A confirmation matching this must have been shown. */
  confirmed?: RegExp;
}

export interface ShowcaseTask {
  id: string;
  /** The site, as people know it. */
  site: string;
  /** What someone would use this for, for the README. */
  useCase: string;
  start: string;
  prompt: string;
  /** Sites added to the task before it starts, as the user would in the panel. */
  sites?: string[];
  /** How the simulated user answers "Allow this step?". */
  confirm: 'allow' | 'deny';
  check: ShowcaseCheck;
  /** Recorded as an animated GIF as well as a screenshot. */
  gif?: boolean;
  /** Text covered in the pictures (not on the page itself), such as an IP address a site echoes. */
  hide?: RegExp;
}

export const SHOWCASE_TASKS: ShowcaseTask[] = [
  {
    id: 'github-compare',
    site: 'GitHub',
    useCase: 'Compare three projects across three tabs',
    start: 'https://github.com/sveltejs/svelte',
    prompt:
      'Compare Svelte, Vue and React on GitHub: for each one, how many stars does the repository have, and what is its latest release? Vue is vuejs/core and React is facebook/react. Give me a table.',
    confirm: 'deny',
    check: { rows: 3, reply: [/svelte/i, /vue/i, /react/i, /\d+(\.\d+)?\s*k|\d{2,3},\d{3}/i] },
    gif: true,
  },
  {
    id: 'hacker-news-digest',
    site: 'Hacker News',
    useCase: 'Catch up on the news',
    start: 'https://news.ycombinator.com/',
    prompt:
      'What are the top 5 stories on Hacker News right now? Give me a table with the title, points and number of comments.',
    confirm: 'deny',
    check: { rows: 5, top: { column: /title/i, items: '.titleline > a' }, reply: [/\d+/] },
  },
  {
    id: 'wikipedia-search',
    site: 'Wikipedia',
    useCase: 'Look something up with the site’s search',
    start: 'https://en.wikipedia.org/wiki/Main_Page',
    prompt:
      'Search Wikipedia for the James Webb Space Telescope. When did it launch, on which rocket, and where in space does it orbit?',
    confirm: 'deny',
    check: { reply: [/2021/, /ariane/i, /L2|lagrang/i] },
    gif: true,
  },
  {
    id: 'weather-forecast',
    site: 'weather.gov',
    useCase: 'Check a forecast through a search box',
    start: 'https://www.weather.gov/',
    prompt: 'What is the weather forecast for Seattle, WA tonight and tomorrow?',
    // The forecast pages are on a different subdomain.
    sites: ['forecast.weather.gov'],
    // The search box sends to forecast.weather.gov, another site, so Tabnaut asks first;
    // someone who asked for a forecast would allow it.
    confirm: 'allow',
    check: { reply: [/tonight/i, /°|degrees|\bhigh\b|\blow\b/i], page: [/seattle/i] },
  },
  {
    id: 'mdn-support',
    site: 'MDN Web Docs',
    useCase: 'Read a table the page builds with script',
    start: 'https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Selectors/:has',
    prompt:
      'Since which version do Firefox and Safari support the CSS :has() selector, according to this page?',
    confirm: 'deny',
    check: { reply: [/121/, /15\.4/] },
  },
  {
    // Not Open Library: it can put a "Verify you are human" check in front of its pages.
    id: 'gutenberg-book',
    site: 'Project Gutenberg',
    useCase: 'Find a book and its details',
    start: 'https://www.gutenberg.org/',
    prompt:
      'Find Pride and Prejudice by Jane Austen on Project Gutenberg. When was the ebook released there, and how many times was it downloaded in the last 30 days?',
    confirm: 'deny',
    check: { reply: [/1998/, /\d{1,3}(,\d{3})+|\d{5,}/] },
  },
  {
    id: 'pizza-order-form',
    site: 'httpbin.org',
    useCase: 'Fill in and send a form, with Tabnaut asking first',
    start: 'https://httpbin.org/forms/post',
    prompt:
      'Order a large pizza with bacon and extra cheese for Ada Lovelace, phone 555-0100, email ada@example.com, delivered at 19:30, with the note "Please ring the bell twice". Then submit the order.',
    confirm: 'allow',
    check: {
      confirmed: /submits a form/i,
      page: [/Ada Lovelace/, /large/, /bacon/, /cheese/, /19:30/, /ring the bell twice/i],
    },
    gif: true,
    // httpbin shows the address the order came from: the recording machine's public IP.
    hide: /(?<="origin": ")[^"]+/,
  },
];

/** The hosts the tasks use, which a `--mode showcase` build may read without a prompt. */
export const SHOWCASE_HOSTS = [
  ...new Set(SHOWCASE_TASKS.flatMap((task) => [new URL(task.start).host, ...(task.sites ?? [])])),
];
