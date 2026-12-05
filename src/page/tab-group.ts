/**
 * Puts the tabs a task opened into one tab group named "Tabnaut", so the user
 * can tell them apart from their own. Chrome has had tab groups for years;
 * Firefox added `tabs.group` in 138 and the `tabGroups` API in 139. Where the
 * API is missing, tabs simply stay ungrouped.
 */
export const GROUP_TITLE = 'Tabnaut';

/**
 * Groups `tabIds` (adding them to `groupId` when it still exists) and returns
 * the group's ID, or null when grouping isn't available.
 */
export async function groupTabs(
  tabIds: readonly number[],
  groupId: number | null,
): Promise<number | null> {
  if (typeof browser.tabs.group !== 'function' || tabIds.length === 0) return groupId;
  const ids = [...tabIds] as [number, ...number[]];
  if (groupId !== null) {
    try {
      return await browser.tabs.group({ tabIds: ids, groupId });
    } catch {
      // The user ungrouped or closed it; make a new one.
    }
  }
  try {
    const first = await browser.tabs.get(ids[0]);
    const id = await browser.tabs.group({
      tabIds: ids,
      createProperties: { windowId: first.windowId },
    });
    await browser.tabGroups?.update(id, { title: GROUP_TITLE, color: 'blue' }).catch(() => {});
    return id;
  } catch {
    return null;
  }
}
