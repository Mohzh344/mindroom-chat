import { setTimeout as sleep } from 'node:timers/promises';
import { expect, type Locator, type Page } from '@playwright/test';

export const threadOverview = (scope: Page | Locator) =>
  scope.locator('[data-room-thread-overview]');

export const toolbarPopovers = [
  ['[data-thread-count]', '[data-info-popover]'],
  ['[data-time-filter-button]', '[data-time-filter-popover]'],
  ['[data-filters-button]', '[data-filters-popover]'],
] as const;

export const selectThreadLayout = async (
  toolbar: Locator,
  layout: 'list' | 'group' | 'columns'
) => {
  const option = toolbar.locator(`[data-layout-option="${layout}"]`);
  await option.click();
  await expect(option).toHaveAttribute('aria-pressed', 'true');
};

type FilterFacet = 'Rooms' | 'People' | 'Tags' | 'Visibility' | 'Saved';
export const filterFacetTab = (popover: Locator, facet: FilterFacet) =>
  popover.locator(`[data-filter-facet="${facet.toLowerCase()}"]`);

export const openFilters = async (toolbar: Locator) => {
  const trigger = toolbar.locator('[data-filters-button]');
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
  return toolbar.locator('[data-filters-popover]');
};

/** Open Filters (if needed) and switch to a facet by its locale-independent ID. */
export const openFilterFacet = async (toolbar: Locator, facet: FilterFacet) => {
  const popover = await openFilters(toolbar);
  const tab = filterFacetTab(popover, facet);
  if ((await tab.getAttribute('aria-selected')) !== 'true') await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  return popover;
};

export const saveCurrentThreadFilter = async (overview: Locator, name: string) => {
  const popover = await openFilters(overview);
  const save = popover.locator('[data-save-filter-button]');
  await expect(save).toHaveAccessibleName('Save filter');
  await save.click();
  await expect(filterFacetTab(popover, 'Saved')).toHaveAttribute('aria-selected', 'true');
  const field = popover.getByRole('textbox', { name: 'View name', exact: true });
  await expect(field).toBeFocused();
  await field.fill(name);
  await popover.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(
    popover.getByRole('tabpanel').getByRole('button', { name, exact: true })
  ).toBeVisible();
  return popover;
};

export const closeFilterPopover = async (toolbar: Locator) => {
  const popover = toolbar.locator('[data-filters-popover]');
  await popover.press('Escape');
  await expect(popover).toHaveCount(0);
  await expect(toolbar.locator('[data-filters-button]')).toBeFocused();
};

/** Includes Done in Compact List, which hides resolved threads by default. */
export const showResolvedThreads = async (scope: Page | Locator) => {
  const toolbar = 'goto' in scope ? threadOverview(scope) : scope;
  await expect(toolbar.locator('[data-filters-button]')).toBeVisible({ timeout: 60_000 });
  const popover = await openFilterFacet(toolbar, 'Visibility');
  const allStatuses = popover.locator('[data-visibility-option="resolved:any"]');
  if ((await allStatuses.getAttribute('aria-pressed')) !== 'true') await allStatuses.click();
  await expect(allStatuses).toHaveAttribute('aria-pressed', 'true');
  await closeFilterPopover(toolbar);
};

export const enableUnreadOnly = async (toolbar: Locator) => {
  const popover = await openFilterFacet(toolbar, 'Visibility');
  const unread = popover.getByRole('button', { name: 'Unread', exact: true });
  if ((await unread.getAttribute('aria-pressed')) !== 'true') await unread.click();
  await expect(unread).toHaveAttribute('aria-pressed', 'true');
  await closeFilterPopover(toolbar);
  await expect(toolbar.locator('[data-filters-button]')).toHaveAccessibleName(/^Filters \d+$/);
};

/** Keeps a sticky record of any loss of the hold, including one a later move reacquired. */
const watchMouseOrderHold = (page: Page) =>
  page.evaluateHandle(() => {
    const attribute = 'data-order-held';
    const held = document.querySelector(`[data-compact-room-view] [${attribute}]`);
    if (!held) throw new Error('Compact order was no longer held when the observer started');
    let dropped = false;
    const chain = new Set<Node>();
    const recordDrops = (records: MutationRecord[]) => {
      if (
        !held.hasAttribute(attribute) ||
        !held.isConnected ||
        records.some((record) =>
          record.type === 'attributes'
            ? record.oldValue === null // The attribute was added back before delivery.
            : Array.from(record.removedNodes).some((node) => chain.has(node))
        )
      ) {
        dropped = true;
      }
    };
    const observer = new MutationObserver(recordDrops);
    observer.observe(held, { attributeFilter: [attribute], attributeOldValue: true });
    // Watch the held element's removal or replacement, including via an ancestor.
    for (let node: Node = held; node.parentNode; node = node.parentNode) {
      chain.add(node);
      observer.observe(node.parentNode, { childList: true });
    }
    return {
      finish: () => {
        recordDrops(observer.takeRecords());
        observer.disconnect();
        return dropped;
      },
      disconnect: () => observer.disconnect(),
    };
  });

/** Keeps the mouse moving over the Compact list while the test waits for a live update. */
export const withMovingMouseOverCard = async <T>(
  page: Page,
  card: Locator,
  run: (point: { x: number; y: number }) => Promise<T>
): Promise<T> => {
  const box = await card.boundingBox();
  if (!box) throw new Error('No card to point at');
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const controller = new AbortController();
  const { signal } = controller;
  const tick = async (dx: number) => {
    const start = performance.now();
    await page.mouse.move(point.x + dx, point.y);
    // Count the move's own time towards the 200 ms between tick starts.
    await sleep(Math.max(0, 200 - (performance.now() - start)), undefined, { signal }).catch(
      (error: unknown) => {
        if (!signal.aborted) throw error;
      }
    );
  };
  const nudge = async () => {
    let dx = 1;
    while (!signal.aborted) {
      // eslint-disable-next-line no-await-in-loop
      await tick(dx);
      dx = 1 - dx;
    }
  };
  const update = async () => {
    await expect(page.locator('[data-compact-room-view] [data-order-held]')).toHaveCount(1);
    const watch = await watchMouseOrderHold(page);
    let finished = false;
    try {
      const result = await run(point);
      const dropped = await watch.evaluate((observer) => observer.finish());
      finished = true;
      expect(dropped, 'the Compact order hold never dropped while the mouse was moving').toBe(
        false
      );
      return result;
    } finally {
      if (!finished) await watch.evaluate((observer) => observer.disconnect()).catch(() => {});
      await watch.dispose().catch(() => {});
    }
  };

  let nudging: Promise<void> | undefined;
  let updating: Promise<T> | undefined;
  try {
    await page.mouse.move(point.x, point.y);
    nudging = nudge();
    updating = update().finally(() => controller.abort());
    const [result] = await Promise.all([updating, nudging]);
    return result;
  } finally {
    controller.abort();
    // A failed move must not leave the test's update running after this helper has exited.
    await Promise.allSettled([updating, nudging]);
  }
};
