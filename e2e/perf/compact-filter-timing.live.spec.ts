import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, hasPrimaryCredentials } from '../env';
import { loginWithPassword } from '../helpers/auth';
import {
  createDefaultThreadFilterState,
  createPrivateRoom,
  joinRoom,
  loginToMatrix,
  matrixFetch,
  registerAgentAccount,
  seedRoomOverviewState,
  sendStateEvent,
  type MatrixSession,
} from '../helpers/matrix';
import { WEBKIT_EXECUTABLE, launchWebKit } from '../helpers/webkit';
import {
  closeFilterPopover,
  openFilterFacet,
  showResolvedThreads,
} from '../helpers/threadOverview';
import { CHROMIUM_WITH_SCROLLBARS } from '../helpers/disposableAccounts';

/**
 * Filtering a big Compact list (live-test lane 6, finding L6-F020): a filter change must show its
 * result within 100 ms.
 *
 * A room holds FILTER_THREADS (default 600) threads, each a root and one reply; every fourth one
 * is resolved. The reader opens it in the Compact view among 24 other rooms and toggles Include
 * Done in Filters > Visibility, then tries a search (a letter no thread has, then Backspace).
 * Opening the popover is setup. Each filter change is timed from its press or keydown to the
 * first frame where the count and the list's first screenful show the result (the next task
 * after that frame is painted); the search's 300 ms pause in typing is not counted. Each change
 * runs FILTER_ROUNDS (default 3) times; the median must stay within FILTER_BUDGET_MS (default 100)
 * and no single run above twice that. Cards outside the window mount only when scrolled into view; the
 * ones a change brings back are measured a block a frame, and the list's scroll range must be
 * measured within FILTER_COMPLETE_BUDGET_MS (default 2000). In Chromium no task between the press
 * and the measured range may take longer than FILTER_BUDGET_MS.
 *
 * Then, once every engine has had its idle run, FILTER_AGENTS (default 8) agents stream replies
 * in threads of their own, an edit a second each, and Include Done is timed again on each
 * engine's page: its median while they stream must stay within FILTER_BUSY_BUDGET_MS (default
 * 150).
 *
 * Chromium at 1280x800 with classic scrollbars, and WebKit when PLAYWRIGHT_WEBKIT_EXECUTABLE names
 * it. Run it on the production build (e2e-slot.sh --preview). The timings go to
 * test-results/perf/compact-filter.json; with FILTER_PROFILE=1, a CPU profile of each Chromium
 * change goes beside it.
 */

const THREADS = Number(process.env.FILTER_THREADS ?? 600);
const ROUNDS = Number(process.env.FILTER_ROUNDS ?? 3);
const BUDGET_MS = Number(process.env.FILTER_BUDGET_MS ?? 100);
const COMPLETE_BUDGET_MS = Number(process.env.FILTER_COMPLETE_BUDGET_MS ?? 2000);
const BUSY_BUDGET_MS = Number(process.env.FILTER_BUSY_BUDGET_MS ?? 150);
const AGENTS = Number(process.env.FILTER_AGENTS ?? 8);
const PROFILE = process.env.FILTER_PROFILE === '1';
const ENGINES = (process.env.FILTER_ENGINES ?? 'chromium,webkit').split(',');
const OTHER_ROOMS = 24;
const OUT_DIR = 'test-results/perf';
const DESKTOP = { width: 1280, height: 800 };

const TOPICS = [
  'Draft the onboarding email',
  'Profile the search API under load',
  'Deploy checklist for the release',
  'Translate the help center batch',
  'Rotate the staging keys',
  'Fix the login timeout on slow networks',
  'Compare vector stores for memory',
  'Write the backup and restore guide',
];
const isResolved = (index: number) => index % 4 === 1;
const RESOLVED = Array.from({ length: THREADS }, (_u, index) => index).filter(isResolved).length;

const send = async (
  homeserver: string,
  session: MatrixSession,
  roomId: string,
  type: string,
  content: Record<string, unknown>
): Promise<string> => {
  const body = await matrixFetch<{ event_id: string }>(
    homeserver,
    `/rooms/${encodeURIComponent(roomId)}/send/${type}/${randomUUID()}`,
    { method: 'PUT', accessToken: session.accessToken, body: JSON.stringify(content) }
  );
  return body.event_id;
};

const threadRelation = (rootId: string, replyTo: string, fallingBack: boolean) => ({
  rel_type: 'm.thread',
  event_id: rootId,
  is_falling_back: fallingBack,
  'm.in_reply_to': { event_id: replyTo },
});

/** Runs `work` over `items` with at most `limit` at a time. */
const pool = async <T>(items: T[], limit: number, work: (item: T) => Promise<void>) => {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: limit }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
    })
  );
};

const wait = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const registerPerson = async (homeserver: string): Promise<MatrixSession> => {
  const body = await matrixFetch<{ access_token: string; user_id: string }>(
    homeserver,
    '/register',
    {
      method: 'POST',
      body: JSON.stringify({
        username: `filter-person-${randomUUID().slice(0, 8)}`,
        password: randomUUID(),
        auth: { type: 'm.login.dummy' },
      }),
    }
  );
  return { accessToken: body.access_token, userId: body.user_id };
};

/** Every agent streams replies in new threads, an edit a second, until `stop`. */
const startAgents = (
  homeserver: string,
  roomId: string,
  poster: MatrixSession,
  agents: MatrixSession[]
) => {
  let running = true;
  const stream = async (agent: MatrixSession, index: number) => {
    await wait((index * 1000) / agents.length);
    for (let round = 1; running; round += 1) {
      const rootId = await send(homeserver, poster, roomId, 'm.room.message', {
        msgtype: 'm.text',
        body: `Agent ${index + 1}, round ${round}: summarize the open questions`,
        'm.mentions': { user_ids: [agent.userId] },
      });
      const replyId = await send(homeserver, agent, roomId, 'm.room.message', {
        msgtype: 'm.text',
        body: 'Thinking...',
        'io.mindroom.stream_status': 'pending',
        'm.relates_to': threadRelation(rootId, rootId, false),
      });
      const words: string[] = [];
      for (let edit = 1; edit <= 12; edit += 1) {
        // A stop ends the reply with its final edit, so no thread stays streaming afterwards.
        const last = edit === 12 || !running;
        if (running) await wait(1000);
        words.push(...Array.from({ length: 4 }, (_u, word) => `word${words.length + word + 1}`));
        const content = {
          msgtype: 'm.notice',
          body: words.join(' '),
          'io.mindroom.stream_status': last ? 'completed' : 'streaming',
        };
        await send(homeserver, agent, roomId, 'm.room.message', {
          ...content,
          body: `* ${content.body}`,
          'm.new_content': content,
          'm.relates_to': { rel_type: 'm.replace', event_id: replyId },
        });
        if (last) break;
      }
    }
  };
  const done = Promise.all(agents.map((agent, index) => stream(agent, index)));
  return {
    stop: async () => {
      running = false;
      await done;
    },
  };
};

/**
 * What a timed change must show. `first`: the list starts with these cards (a screenful) and the
 * logical count says `count`; the change counts as shown then. While new threads arrive, `hidden`
 * is the difference from the filter bar's room total.
 */
type Expect = {
  first?: string[];
  count?: number;
  hidden?: number;
  resolved?: number;
};
type Timing = { shown?: number; complete?: number; longestTask?: number; error?: string };

/**
 * Installed before the app. `arm(expect)` starts a timing at the next press or keydown: `shown`
 * when the frame after the list shows `expect` has been painted (the next task after it),
 * `complete` when the list's scroll range is measured (`data-cards-pending` is gone), and the
 * longest task in between (Chromium only).
 */
const instrument = () => {
  const state: { timing?: Timing } = {};
  const longTasks: { start: number; duration: number }[] = [];
  try {
    new PerformanceObserver((list) => {
      list.getEntries().forEach((entry) => {
        longTasks.push({ start: entry.startTime, duration: entry.duration });
      });
    }).observe({ type: 'longtask', buffered: false });
  } catch {
    // WebKit has no long task entries.
  }
  const cardIds = () =>
    [...document.querySelectorAll('[data-compact-room-view="true"] [data-thread-root-id]')].map(
      (card) => card.getAttribute('data-thread-root-id') ?? ''
    );
  const total = () =>
    Number(
      document
        .querySelector('[data-room-thread-overview] [data-thread-count] [data-reserve]')
        ?.getAttribute('data-reserve') ?? Number.NaN
    );
  const counted = () =>
    Number(
      document.querySelector('[data-compact-room-view]')?.getAttribute('data-compact-card-count') ??
        Number.NaN
    );
  // The count the filter bar shows, which a commit can update after the list.
  const chip = () =>
    Number(
      document.querySelector('[data-room-thread-overview] [data-thread-count]')?.textContent?.trim()
    );
  const arm = (expected: Expect) => {
    const timing: Timing = {};
    state.timing = timing;
    const shownNow = () => {
      const ids = cardIds();
      const count = counted();
      if (expected.first?.some((id, index) => ids[index] !== id)) return false;
      if (chip() !== count) return false;
      if (expected.count !== undefined && count !== expected.count) return false;
      if (expected.hidden !== undefined && total() - count !== expected.hidden) return false;
      if (
        expected.resolved !== undefined &&
        document.querySelectorAll(
          '[data-compact-room-view] [data-thread-root-id][data-attention-state="resolved"]'
        ).length !== expected.resolved
      )
        return false;
      if (count === 0 ? ids.length !== 0 : ids.length === 0) return false;
      return true;
    };
    const start = () => {
      document.removeEventListener('pointerdown', start, true);
      document.removeEventListener('keydown', start, true);
      // Not the event's timeStamp: WebKit stamps synthesized pointer events from another clock.
      const startedAt = performance.now();
      const finish = () => {
        timing.longestTask = Math.round(
          Math.max(
            0,
            ...longTasks
              .filter(
                (task) =>
                  task.start + task.duration >= startedAt &&
                  task.start <= startedAt + timing.complete!
              )
              .map((task) => task.duration)
          )
        );
      };
      const check = () => {
        if (performance.now() - startedAt > 15_000) {
          timing.error = `${
            cardIds().length
          } mounted, ${counted()} listed of ${total()}; expected ${JSON.stringify({
            ...expected,
            first: expected.first?.length,
          })}`;
          return;
        }
        if (timing.shown === undefined && shownNow()) {
          // The frame that shows the result is painted before the next task runs.
          setTimeout(() => {
            timing.shown = performance.now() - startedAt;
            requestAnimationFrame(check);
          }, 0);
          return;
        }
        if (
          timing.shown !== undefined &&
          !document.querySelector('[data-compact-room-view][data-cards-pending]')
        ) {
          timing.complete = performance.now() - startedAt;
          // Long tasks are reported after they end; read them a moment later.
          setTimeout(finish, 50);
          return;
        }
        requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    };
    // Include the whole interaction, starting at pointerdown or keydown, before activation.
    document.addEventListener('pointerdown', start, true);
    document.addEventListener('keydown', start, true);
  };
  (window as unknown as { __filterTiming: unknown }).__filterTiming = { state, arm };
};

type FilterTiming = { state: { timing?: Timing }; arm: (expected: Expect) => void };

/** Times `act`, which must leave the list showing `expected`. */
const timeChange = async (
  page: Page,
  expected: Expect,
  act: () => Promise<void>
): Promise<Required<Omit<Timing, 'error'>>> => {
  await page.evaluate((value) => {
    (window as unknown as { __filterTiming: FilterTiming }).__filterTiming.arm(value);
  }, expected);
  await act();
  const handle = await page.waitForFunction(
    () => {
      const { timing } = (window as unknown as { __filterTiming: FilterTiming }).__filterTiming
        .state;
      if (timing?.error) return timing;
      return timing?.longestTask === undefined || timing.shown === undefined ? false : timing;
    },
    undefined,
    { timeout: 20_000, polling: 100 }
  );
  const result = (await handle.jsonValue()) as Timing;
  if (result.error !== undefined) throw new Error(result.error);
  return {
    shown: Math.round(result.shown ?? Number.NaN),
    complete: Math.round(result.complete ?? Number.NaN),
    longestTask: result.longestTask ?? 0,
  };
};

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
};

type Seeded = { roomId: string; poster: MatrixSession; agents: MatrixSession[] };

const seedRoom = async (homeserver: string, reader: MatrixSession): Promise<Seeded> => {
  const poster = await registerPerson(homeserver);
  const agents = await Promise.all(
    Array.from({ length: Math.max(1, AGENTS) }, (_u, index) =>
      registerAgentAccount(homeserver, `filter${index + 1}`)
    )
  );
  const roomId = await createPrivateRoom(homeserver, poster.accessToken, {
    name: `Filter room ${Date.now()}`,
    topic: 'Hundreds of threads to filter',
    invite: [reader.userId, ...agents.map((agent) => agent.userId)],
  });
  await Promise.all(
    [reader, ...agents].map((session) => joinRoom(homeserver, session.accessToken, roomId))
  );
  await pool(
    Array.from({ length: THREADS }, (_u, index) => index),
    12,
    async (index) => {
      const author = index % 3 === 0 ? reader : poster;
      const rootId = await send(homeserver, author, roomId, 'm.room.message', {
        msgtype: 'm.text',
        body: `${TOPICS[index % TOPICS.length]} ${index}: what is left before Friday?`,
      });
      const agent = agents[index % agents.length]!;
      await send(homeserver, agent, roomId, 'm.room.message', {
        msgtype: 'm.notice',
        body: `Thread ${index}: two items are left, the review and the rollout note. I will post both today.`,
        'm.relates_to': threadRelation(rootId, rootId, true),
      });
      if (isResolved(index)) {
        await sendStateEvent(
          homeserver,
          poster.accessToken,
          roomId,
          'com.mindroom.thread.tags',
          JSON.stringify([rootId, 'resolved']),
          { set_by: poster.userId, set_at: new Date().toISOString() }
        );
      }
    }
  );
  // Other rooms in the sidebar, as an account in use has.
  await pool(
    Array.from({ length: OTHER_ROOMS }, (_u, index) => index),
    6,
    async (index) => {
      const otherId = await createPrivateRoom(homeserver, poster.accessToken, {
        name: `Side room ${index + 1}`,
        topic: 'Other work',
        invite: [reader.userId],
      });
      await joinRoom(homeserver, reader.accessToken, otherId);
      await send(homeserver, poster, otherId, 'm.room.message', {
        msgtype: 'm.text',
        body: `Notes for side room ${index + 1}`,
      });
    }
  );
  return { roomId, poster, agents };
};

// A trace snapshots the whole page at every action, which would cost more than the page does.
test.use({ trace: 'off', video: 'off', screenshot: 'off', actionTimeout: 30_000 });

test.describe('compact filter timing', () => {
  test.skip(!hasPrimaryCredentials(), 'needs the e2e homeserver');
  test.setTimeout(20 * 60_000);

  test('filters a 600-thread Compact list within 100 ms', async ({ baseURL }) => {
    const homeserver = getHomeserver();
    const { username, password } = getPrimaryCredentials();
    const reader = await loginToMatrix(homeserver, username, password);
    const seedStart = Date.now();
    const seeded = await seedRoom(homeserver, reader);
    const seedSeconds = Math.round((Date.now() - seedStart) / 1000);

    mkdirSync(OUT_DIR, { recursive: true });
    const launchers: Record<string, () => Promise<Browser>> = {
      webkit: launchWebKit,
      chromium: () => chromium.launch(CHROMIUM_WITH_SCROLLBARS),
    };
    const engines = ENGINES.filter((engine) => engine !== 'webkit' || !!WEBKIT_EXECUTABLE);
    const results: Record<string, unknown>[] = [];
    const browsers: Browser[] = [];
    // Each engine's page is timed again while the agents stream, once every engine has had its
    // idle run: a client that starts after the agents ran would see other threads.
    const busyRuns: { result: Record<string, unknown>; measure: () => Promise<number[]> }[] = [];

    try {
      for (const engine of engines) {
        const launch = launchers[engine];
        if (!launch) throw new Error(`Unknown engine ${engine}`);
        const browser = await launch();
        browsers.push(browser);
        const context = await browser.newContext({
          baseURL,
          viewport: DESKTOP,
          locale: 'en-US',
        });
        await context.addInitScript(instrument);
        const page = await context.newPage();
        await loginWithPassword(page, { homeserver, username, password });
        await seedRoomOverviewState({
          page,
          roomId: seeded.roomId,
          userId: reader.userId,
          viewMode: 'compact',
          filterState: { ...createDefaultThreadFilterState(), resolved: 'exclude' },
        });
        await page.goto(`/home/${encodeURIComponent(seeded.roomId)}`);
        const view = page.locator('[data-compact-room-view="true"]');
        const cards = view.locator('[data-thread-root-id]');
        const total = THREADS;
        await expect(view).toBeVisible({ timeout: 120_000 });
        const overview = page.locator('[data-room-thread-overview]');
        const toolbar = overview.getByRole('toolbar', { name: 'Thread filters' });
        await expect(toolbar.locator('[data-layout-option="list"]')).toHaveAttribute(
          'aria-pressed',
          'true'
        );
        // Compact opens with done threads hidden; the timing starts with every thread shown.
        await showResolvedThreads(overview);
        await expect(view, 'all threads listed').toHaveAttribute(
          'data-compact-card-count',
          String(total),
          { timeout: 180_000 }
        );
        const count = toolbar.locator('[data-thread-count]');
        // The filter bar still shows the full count, not the mounted window.
        await expect(count).toHaveText(String(total), { timeout: 120_000 });
        await page.mouse.move(1, 1);
        // Let the list settle (cache writes, receipts) before timing it.
        await wait(3_000);
        // What each change must show comes from the unfiltered cards and their resolved marks,
        // not from what the filter shows: a filter that reordered its cards would pass otherwise.
        const top = await cards.evaluateAll((elements) =>
          elements.map((card) => ({
            id: card.getAttribute('data-thread-root-id') ?? '',
            resolved: card.getAttribute('data-attention-state') === 'resolved',
          }))
        );
        const firstOf = (shown: typeof top) => shown.slice(0, 6).map((card) => card.id);
        const showingAll: Expect = { first: firstOf(top), count: total };
        const showingUnresolved: Expect = {
          first: firstOf(top.filter((card) => !card.resolved)),
          count: total - RESOLVED,
        };
        expect(showingUnresolved.first).toHaveLength(6);
        expect(showingUnresolved.first).not.toEqual(showingAll.first);
        const visibility = await openFilterFacet(toolbar, 'Visibility');
        const status = visibility.getByRole('group', { name: 'Status' });
        const includeDone = status.getByRole('button', { name: 'All' });
        const openOnly = status.getByRole('button', { name: 'Open' });
        // One untimed round first.
        await expect(includeDone).toHaveAttribute('aria-pressed', 'true');
        await openOnly.click();
        await expect(view).toHaveAttribute('data-compact-card-count', String(total - RESOLVED));
        await includeDone.click();
        await expect(view).toHaveAttribute('data-compact-card-count', String(total));

        const cdp = engine === 'chromium' && PROFILE ? await context.newCDPSession(page) : null;
        const profiled = async <T>(name: string, run: () => Promise<T>) => {
          if (!cdp) return run();
          await cdp.send('Profiler.enable');
          await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
          await cdp.send('Profiler.start');
          const result = await run();
          const { profile } = await cdp.send('Profiler.stop');
          writeFileSync(
            `${OUT_DIR}/compact-filter-${engine}-${name}.cpuprofile`,
            JSON.stringify(profile)
          );
          return result;
        };

        const timings: Record<
          string,
          { shown: number[]; complete: number[]; longestTask: number[] }
        > = {};
        const record = async (
          name: string,
          expected: Expect,
          act: () => Promise<void>,
          pauseMs = 0
        ) => {
          const entry = (timings[name] ??= { shown: [], complete: [], longestTask: [] });
          const label = `${name.replace(/\W+/g, '-')}-${entry.shown.length}`;
          const timing = await profiled(label, () => timeChange(page, expected, act));
          entry.shown.push(timing.shown - pauseMs);
          entry.complete.push(timing.complete - pauseMs);
          entry.longestTask.push(timing.longestTask);
          await page.mouse.move(1, 1);
          await wait(500);
        };

        for (let round = 0; round < ROUNDS; round += 1) {
          await record('include done off', { ...showingUnresolved, resolved: 0 }, () =>
            openOnly.click()
          );
          await record('include done on', showingAll, () => includeDone.click());
        }
        await closeFilterPopover(toolbar);
        const searchToggle = toolbar.getByRole('button', { name: 'Search threads' });
        const search = toolbar.locator('[data-search-input]');
        await searchToggle.click();
        await expect(search).toHaveValue('');
        await search.click();
        for (let round = 0; round < ROUNDS; round += 1) {
          // The search applies after a 300 ms pause in typing; the time after it counts.
          await record('search, no match', { count: 0 }, () => page.keyboard.press('q'), 300);
          await record('search cleared', showingAll, () => page.keyboard.press('Backspace'), 300);
        }
        await searchToggle.click();
        await page.screenshot({ path: `${OUT_DIR}/compact-filter-${engine}.png` });

        const summary = Object.fromEntries(
          Object.entries(timings).map(([name, entry]) => [
            name,
            {
              shown: entry.shown,
              median: median(entry.shown),
              complete: entry.complete,
              longestTask: entry.longestTask,
            },
          ])
        );
        const result: Record<string, unknown> = {
          engine,
          threads: total,
          seedSeconds,
          idle: summary,
        };
        results.push(result);
        busyRuns.push({
          result,
          // New threads are unresolved and may push all resolved cards out of the window.
          measure: async () => {
            const busy: number[] = [];
            await openFilterFacet(toolbar, 'Visibility');
            await expect(includeDone).toHaveAttribute('aria-pressed', 'true');
            for (let round = 0; round < ROUNDS * 2; round += 1) {
              const timing = await profiled(`busy-${round}`, () =>
                timeChange(
                  page,
                  round % 2 === 0 ? { hidden: RESOLVED, resolved: 0 } : { hidden: 0 },
                  () => (round % 2 === 0 ? openOnly : includeDone).click()
                )
              );
              busy.push(timing.shown);
              await page.mouse.move(1, 1);
              await wait(700);
            }
            await closeFilterPopover(toolbar);
            return busy;
          },
        });
      }

      const load = startAgents(homeserver, seeded.roomId, seeded.poster, seeded.agents);
      try {
        await wait(5_000);
        for (const run of busyRuns) {
          const busy = await run.measure();
          run.result.busy = { values: busy, median: median(busy) };
          // eslint-disable-next-line no-console
          console.log(`PERF ${JSON.stringify(run.result)}`);
        }
      } finally {
        await load.stop();
      }
    } finally {
      await Promise.all(browsers.map((browser) => browser.close()));
    }

    writeFileSync(`${OUT_DIR}/compact-filter.json`, JSON.stringify(results, null, 1));
    for (const result of results) {
      const engine = String(result.engine);
      const idle = result.idle as Record<
        string,
        { shown: number[]; median: number; complete: number[]; longestTask: number[] }
      >;
      for (const [name, entry] of Object.entries(idle)) {
        expect
          .soft(entry.median, `${engine} ${name}: shown, median (ms)`)
          .toBeLessThanOrEqual(BUDGET_MS);
        expect
          .soft(Math.max(...entry.shown), `${engine} ${name}: shown, slowest (ms)`)
          .toBeLessThanOrEqual(BUDGET_MS * 2);
        expect
          .soft(Math.max(...entry.complete), `${engine} ${name}: scroll range measured (ms)`)
          .toBeLessThanOrEqual(COMPLETE_BUDGET_MS);
        expect
          .soft(Math.max(...entry.longestTask), `${engine} ${name}: longest task (ms)`)
          .toBeLessThanOrEqual(BUDGET_MS);
      }
      const busy = result.busy as { values: number[]; median: number };
      expect
        .soft(busy.median, `${engine} Include Done while streaming, median (ms)`)
        .toBeLessThanOrEqual(BUSY_BUDGET_MS);
    }
  });
});
