import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as homeserver,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createDefaultThreadFilterState,
  createPrivateRoom,
  joinRoom,
  matrixFetch,
  registerAgentAccount,
  seedRoomOverviewState,
  sendRoomMessage,
} from '../helpers/matrix';
import { pressPaletteShortcut } from '../helpers/paletteShortcut';
import { summariesOnly, type ThreadSummaryRoot } from '../helpers/threadSummaries';

const TITLE = 'Rollout dates and approvals';
const ANSWER = 'The Friday rollout is approved.';
const MARKED_ROOT = 'Should we update the staging notes?';
const MARKED_REPLY = 'I will post the notes this afternoon.';
const NON_TITLE = 'Fake staging title';

const threadRelation = (rootId: string) => ({
  rel_type: 'm.thread',
  event_id: rootId,
  is_falling_back: true,
  'm.in_reply_to': { event_id: rootId },
});

const summary = (title: string) => ({
  version: 1,
  summary: title,
  generated_at: new Date().toISOString(),
  message_count: 1,
});

test.use({ serviceWorkers: 'block' });

test.beforeEach(async () => {
  if (await disposableHomeserverIsUp()) return;
  const message = `No disposable homeserver at ${homeserver}; run \`just hs-up\``;
  if (process.env.CI) throw new Error(message);
  test.skip(true, message);
});

test('the server bundles an old title and an edited latest reply without thread history', async ({
  page,
}) => {
  const reader = await registerDisposableUser(`bundle_reader_${randomUUID()}`, randomUUID());
  const helper = await registerAgentAccount(homeserver, 'bundle_helper');
  const titler = await registerAgentAccount(homeserver, 'bundle_titler');
  const roomId = await createPrivateRoom(homeserver, reader.accessToken, {
    name: 'Release planning',
    invite: [helper.userId, titler.userId],
  });
  await joinRoom(homeserver, helper.accessToken, roomId);
  await joinRoom(homeserver, titler.accessToken, roomId);

  const rootId = await sendRoomMessage(homeserver, reader.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Please check the rollout plan.',
  });
  const relation = threadRelation(rootId);
  const titleId = await sendRoomMessage(homeserver, titler.accessToken, roomId, {
    msgtype: 'm.notice',
    body: TITLE,
    'm.relates_to': relation,
    'io.mindroom.thread_summary': summary(TITLE),
  });
  let lastReplyId = '';
  // More replies than the old 50-event scan (mindroom-tuwunel#198).
  for (let i = 1; i <= 55; i += 1) {
    lastReplyId = await sendRoomMessage(homeserver, helper.accessToken, roomId, {
      msgtype: 'm.text',
      body: `Rollout check ${i} is pending.`,
      'm.relates_to': relation,
    });
  }
  const editId = await sendRoomMessage(homeserver, helper.accessToken, roomId, {
    msgtype: 'm.text',
    body: `* ${ANSWER}`,
    'm.new_content': { msgtype: 'm.text', body: ANSWER, 'm.relates_to': relation },
    'm.relates_to': { rel_type: 'm.replace', event_id: lastReplyId },
  });

  const markedRootId = await sendRoomMessage(homeserver, reader.accessToken, roomId, {
    msgtype: 'm.text',
    body: MARKED_ROOT,
  });
  const markedReplyId = await sendRoomMessage(homeserver, helper.accessToken, roomId, {
    msgtype: 'm.text',
    body: MARKED_REPLY,
    'm.relates_to': threadRelation(markedRootId),
    'io.mindroom.thread_summary': summary(NON_TITLE),
  });

  const getBundle = async (id: string) => {
    const root = await matrixFetch<ThreadSummaryRoot>(
      homeserver,
      `/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(id)}`,
      { accessToken: reader.accessToken }
    );
    return root.unsigned?.['m.relations']?.['m.thread'];
  };
  const bundle = await getBundle(rootId);
  expect(
    bundle?.['io.mindroom.title']?.event_id,
    'io.mindroom.title survives 55 later replies'
  ).toBe(titleId);
  const latestReply = bundle?.['io.mindroom.latest_reply'];
  expect(latestReply?.event_id).toBe(lastReplyId);
  const edit = latestReply?.unsigned?.['m.relations']?.['m.replace'];
  expect(edit).toMatchObject({
    event_id: editId,
    content: {
      'm.relates_to': { rel_type: 'm.replace', event_id: lastReplyId },
      'm.new_content': { body: ANSWER },
    },
  });
  expect(edit).not.toHaveProperty(['unsigned', 'm.relations']);

  const markedBundle = await getBundle(markedRootId);
  expect(markedBundle?.['io.mindroom.title']).toBeUndefined();
  expect(markedBundle?.['io.mindroom.latest_reply']?.event_id).toBe(markedReplyId);

  await summariesOnly(page, [rootId, markedRootId], [editId]);
  try {
    await loginWithPassword(page, { homeserver, ...reader });
    await seedRoomOverviewState({
      page,
      roomId,
      userId: reader.userId,
      viewMode: 'compact',
      filterState: createDefaultThreadFilterState(),
    });
    await page.goto(`/home/${encodeURIComponent(roomId)}`);
    const compact = page.locator('[data-compact-room-view="true"]');
    const card = (id: string) => compact.locator(`button[data-thread-root-id="${id}"]`);
    const preview = (id: string) => card(id).locator('[data-compact-card-preview="true"]');
    await expect(card(rootId).getByText(TITLE, { exact: true })).toBeVisible();
    await expect(preview(rootId)).toContainText(ANSWER);
    await expect(card(markedRootId).getByText(MARKED_ROOT, { exact: true })).toBeVisible();
    await expect(preview(markedRootId)).toContainText(MARKED_REPLY);
    await expect(card(markedRootId)).not.toContainText(NON_TITLE);

    await pressPaletteShortcut(page);
    const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
    await palette.getByRole('tab', { name: 'Threads', exact: true }).click();
    await palette.getByRole('combobox').fill(TITLE);
    await expect(palette.locator(`[data-kind="thread"][data-item-id$="${rootId}"]`)).toContainText(
      TITLE
    );
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});
