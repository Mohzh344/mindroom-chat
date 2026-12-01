import type { Page } from '@playwright/test';

export type ThreadSummaryRoot = {
  unsigned?: {
    'm.relations'?: {
      'm.thread'?: {
        'io.mindroom.title'?: { event_id: string };
        'io.mindroom.latest_reply'?: {
          event_id: string;
          unsigned?: { 'm.relations'?: { 'm.replace'?: unknown } };
        };
      };
    };
  };
};

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

// Hold lazy history reads and drop standalone replies, titles and edits. Never walk into an
// event: a root's unsigned bundle must reach the browser intact. Use a context without service
// workers, which can bypass the route (notably in WebKit).
export const summariesOnly = async (page: Page, rootIds: string[], editIds: string[]) => {
  const roots = new Set(rootIds);
  const edits = new Set(editIds);
  const inThread = (value: unknown): boolean => {
    if (!record(value) || typeof value.event_id !== 'string' || !record(value.content)) {
      return false;
    }
    const relation = value.content['m.relates_to'];
    return (
      edits.has(value.event_id) ||
      (record(relation) &&
        relation.rel_type === 'm.thread' &&
        typeof relation.event_id === 'string' &&
        roots.has(relation.event_id))
    );
  };
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.filter((item: unknown) => !inThread(item)).map(visit);
    if (!record(value) || typeof value.event_id === 'string') return value;
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, visit(entry)]));
  };

  await page.route('**/_matrix/client/**', async (route) => {
    const url = new URL(route.request().url());
    if (
      route.request().method() !== 'GET' ||
      !/\/rooms\/[^/]+\/(messages|threads|event|context|relations)(\/|$)|\/sync$/.test(url.pathname)
    ) {
      await route.continue();
      return;
    }
    const relatedTo = /\/relations\/([^/]+)/.exec(url.pathname)?.[1];
    if (relatedTo && roots.has(decodeURIComponent(relatedTo))) return;
    // Shorten long polls so the next sync can confirm catch-up before screenshots.
    if (url.pathname.endsWith('/sync')) url.searchParams.set('timeout', '1000');
    const response = await route.fetch({ url: url.href, timeout: 60_000 });
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const data: unknown = await response.json();
    if (inThread(data) || (record(data) && inThread(data.event))) {
      await route.fulfill({
        status: 404,
        json: { errcode: 'M_NOT_FOUND', error: 'Event not found.' },
      });
      return;
    }
    await route.fulfill({ response, json: visit(data) });
  });
};
