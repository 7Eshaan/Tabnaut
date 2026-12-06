/**
 * The tabs one task may use: the tab it started in, plus the tabs it opened.
 * The agent refers to them by small numbers ("tab 2") that are never reused,
 * not by browser tab IDs. Other tabs the user has open are out of reach.
 */

/** The most tabs one task may open. */
export const TAB_LIMIT = 6;

export interface TaskTab {
  /** What the agent calls it: 1 for the starting tab, then 2, 3… */
  label: number;
  /** The browser's tab ID. */
  id: number;
  /** Whether the task opened it (and so may close it). */
  opened: boolean;
}

/** Saved in the checkpoint, so a resumed task keeps its tabs. */
export interface TaskTabsState {
  tabs: TaskTab[];
  current: number;
}

export class TaskTabs {
  #tabs: TaskTab[];
  #current: number;
  #next: number;

  constructor(start: number | TaskTabsState) {
    if (typeof start === 'number') {
      this.#tabs = [{ label: 1, id: start, opened: false }];
      this.#current = 1;
    } else {
      this.#tabs = start.tabs.map((tab) => ({ ...tab }));
      this.#current = start.current;
    }
    this.#next = Math.max(0, ...this.#tabs.map((tab) => tab.label)) + 1;
  }

  get all(): readonly TaskTab[] {
    return this.#tabs;
  }

  /** The tab the task works in; null once all of its tabs are closed. */
  get current(): TaskTab | null {
    return this.byLabel(this.#current) ?? this.#tabs[0] ?? null;
  }

  /** How many tabs this task opened that are still open. */
  get opened(): number {
    return this.#tabs.filter((tab) => tab.opened).length;
  }

  byLabel(label: number): TaskTab | undefined {
    return this.#tabs.find((tab) => tab.label === label);
  }

  byId(id: number): TaskTab | undefined {
    return this.#tabs.find((tab) => tab.id === id);
  }

  /** Adds a tab the task opened and returns it. */
  add(id: number): TaskTab {
    const tab = { label: this.#next++, id, opened: true };
    this.#tabs.push(tab);
    return tab;
  }

  select(label: number): void {
    if (this.byLabel(label)) this.#current = label;
  }

  /** Forgets a tab. If it was the current one, the first remaining tab becomes current. */
  remove(label: number): void {
    this.#tabs = this.#tabs.filter((tab) => tab.label !== label);
    if (this.#current === label && this.#tabs[0]) this.#current = this.#tabs[0].label;
  }

  get state(): TaskTabsState {
    return { tabs: this.#tabs.map((tab) => ({ ...tab })), current: this.#current };
  }
}
