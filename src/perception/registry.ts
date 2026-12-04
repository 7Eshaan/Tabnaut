/**
 * Temporary element IDs. An element keeps its ID for as long as it lives, so
 * the model sees the same number across snapshots. Elements are held weakly
 * and the IDs never touch the page's DOM (no attributes the page could read
 * or forge).
 */
export class ElementRegistry {
  #ids = new WeakMap<Element, number>();
  #elements = new Map<number, WeakRef<Element>>();
  #next = 1;

  /** Returns the element's ID, giving it a new one if needed. */
  idFor(element: Element): number {
    let id = this.#ids.get(element);
    if (id === undefined) {
      id = this.#next++;
      this.#ids.set(element, id);
    }
    // Re-adds elements that were pruned while detached and later reattached.
    if (!this.#elements.has(id)) this.#elements.set(id, new WeakRef(element));
    return id;
  }

  /** The element with this ID, if it still exists and is still in a document. */
  resolve(id: number): Element | undefined {
    const element = this.#elements.get(id)?.deref();
    if (!element?.isConnected) {
      this.#elements.delete(id);
      return undefined;
    }
    return element;
  }

  /** Forgets elements that were garbage collected or removed from the page. */
  prune(): void {
    for (const [id, ref] of this.#elements) {
      if (!ref.deref()?.isConnected) this.#elements.delete(id);
    }
  }

  get size(): number {
    return this.#elements.size;
  }
}
