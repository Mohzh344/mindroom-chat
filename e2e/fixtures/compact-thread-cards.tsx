import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Box, Icon, IconButton, Icons } from 'folds';
import 'folds/dist/style.css';
import '@fontsource-variable/inter';
import '../../src/index.css';
import i18n from '../../src/app/i18n/i18n';
import { LightTheme, THEMES } from '../../src/app/theme/useTheme';
import { applyThemeToDom } from '../../src/app/theme/themeBootstrap';
import { CompactThreadCard } from '../../src/app/threads/overview/CompactThreadCard';
import { CompactThreadColumns } from '../../src/app/threads/overview/CompactThreadColumns';
import type {
  CompactThreadSection,
  CompactThreadSectionId,
} from '../../src/app/threads/overview/compactThreadSections';
import {
  CompactCardSwipe,
  useCompactCardSwipeList,
} from '../../src/app/threads/overview/CompactCardSwipe';
import { SwipeList } from '../../src/app/threads/overview/CompactCardSwipe.css';
import {
  formatCompactThreadMessageCount,
  getCompactThreadMessageCountLabel,
} from '../../src/app/threads/overview/compactThreadCardViewModel';
import * as css from '../../src/app/threads/overview/CompactRoomView.css';
import { CommandPaletteSearchField } from '../../src/app/command-palette/CommandPaletteSearchField';
import type {
  CompactThreadCardViewModel,
  ThreadParticipantViewModel,
} from '../../src/app/event-store/threads/types';

// Screenshot fixture for the compact room view: a realistic agent room with
// unread, streaming, scheduled, tagged and resolved threads, rendered by the
// production card inside the same shell, swipe and action buttons as
// CompactRoomView. A swipe toggles a card's resolution; opening a card records
// its thread in `body[data-opened-thread]`.
// Query parameters: `lang` (default en), `theme` (a theme name such as dark or green; default
// light) and `crowded` (any value: busy placeholder cards instead, each with three
// writers, tags and a client plugin's pull request chips in its last row), and `columns` (the
// zoomed-out Columns board).

const params = new URLSearchParams(window.location.search);
if (params.has('columns')) document.documentElement.style.fontSize = '50%';
applyThemeToDom(THEMES.find((theme) => theme.id === `${params.get('theme')}-theme`) ?? LightTheme);

const avatar = (background: string, label: string) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="${background}"/><text x="16" y="21" font-size="15" text-anchor="middle" font-family="sans-serif" fill="white">${label}</text></svg>`
  )}`;

const mind = {
  userId: '@mindroom_mind:example.org',
  displayName: 'Mind',
  avatarUrl: avatar('#e07a5f', '🧠'),
  model: { provider: 'anthropic', id: 'claude-example' },
};
const mara = {
  userId: '@mara:example.org',
  displayName: 'Mara',
  avatarUrl: avatar('#3d405b', 'M'),
};
const larch = {
  userId: '@mindroom_larch:example.org',
  displayName: 'Larch',
  avatarUrl: avatar('#81b29a', 'L'),
  model: { provider: 'openai', id: 'gpt-example' },
};
const fern = {
  userId: '@mindroom_fern:example.org',
  displayName: 'Fern',
  avatarUrl: avatar('#558ca1', 'F'),
  model: { provider: 'google', id: 'gemini-example' },
};

const minutes = (count: number) => Date.now() - count * 60_000;
const days = (count: number) => Date.now() - count * 86_400_000 - 3_600_000;

type Sample = {
  title: string;
  tools?: number;
  preview: string;
  messageCount: number;
  lastActivityTs: number;
  participants?: ThreadParticipantViewModel[];
  tags?: string[];
  isUnread?: boolean;
  isStreaming?: boolean;
  isResolved?: boolean;
  scheduled?: string;
  trigger?: string;
  snoozedUntilTs?: number;
  /** A client plugin's chips on the card (the pull request plugin's), and a count of the rest. */
  pullRequest?: { repo: string; number: number; more?: number };
};

const samples: Sample[] = [
  {
    title: '🎙️ Recording a practice introduction for the neighborhood radio show',
    tools: 11,
    preview: 'The first cut is ready. I am marking the spots where the music fades in.',
    messageCount: 7,
    lastActivityTs: minutes(1),
    isStreaming: true,
    isUnread: true,
  },
  {
    title: '📝 Drafting a follow-up post about the community garden and its first harvest',
    tools: 4,
    preview: "Here's the new draft, with the volunteer quotes grouped by topic.",
    messageCount: 25,
    lastActivityTs: days(2),
    participants: [mind, mara],
    tags: ['blog', 'mindroom'],
    isUnread: true,
  },
  {
    title: '🔎 Checking which display name to use for the workshop host',
    tools: 1,
    preview: 'Use Rowan for the host and Birch for the demo account.',
    messageCount: 4,
    lastActivityTs: days(2),
    participants: [mara, larch],
  },
  {
    title: '🔍 Checking the supply list for the weekend pottery class',
    tools: 2,
    preview: 'All the supplies are in the studio except the spare brushes.',
    messageCount: 5,
    lastActivityTs: days(3),
    participants: [mara],
    scheduled: 'ma 09:00',
  },
  {
    title:
      'EXAMPLE-307: the practice broadcast stopped playing before the second segment. The audio team is testing a shorter transition and a different recording format.',
    tools: 6,
    preview: 'The sample clip plays correctly after the transition is shortened.',
    messageCount: 11,
    lastActivityTs: days(5),
    participants: [mind],
    tags: ['example-307', 'audio'],
  },
  {
    title: '🔍 EXAMPLE-303: reconciling two copies of the workshop attendance list',
    tools: 3,
    preview: 'Both lists now agree after removing the practice entries.',
    messageCount: 9,
    lastActivityTs: days(5),
    participants: [fern, mara],
    isResolved: true,
  },
];

const crowd = [mind, larch, mara];

const crowdedSamples: Sample[] = [
  {
    title: '🧪 Example thread with a long enough title',
    tools: 4,
    preview: 'Placeholder preview text for the first sample card.',
    messageCount: 43,
    lastActivityTs: minutes(11),
    participants: crowd,
    tags: ['alpha', 'beta', 'gamma'],
    pullRequest: { repo: 'example-repo', number: 101, more: 7 },
  },
  {
    title: '🧪 Example thread that is streaming',
    tools: 8,
    preview: 'A',
    messageCount: 66,
    lastActivityTs: minutes(0),
    participants: crowd,
    tags: ['delta', 'epsilon'],
    isStreaming: true,
    pullRequest: { repo: 'example', number: 2002, more: 1 },
  },
  {
    title: '🧪 Example thread whose title wraps onto a second line on a phone',
    tools: 5,
    preview: 'Placeholder preview text that is long enough to end in an ellipsis.',
    messageCount: 50,
    lastActivityTs: minutes(27),
    participants: crowd,
    tags: ['zeta', 'eta'],
    scheduled: 'every weekday at 09:00, at 12:00 and at 17:00 local time',
    snoozedUntilTs: days(-400),
    pullRequest: { repo: 'example-other', number: 303, more: 10 },
  },
  {
    title: '🧪 Example unread thread with several numbers #1, #2, #3, #4',
    tools: 9,
    preview: 'Placeholder preview text for an unread sample card.',
    messageCount: 52,
    lastActivityTs: minutes(1),
    participants: crowd,
    tags: ['theta', 'iota', 'kappa'],
    isUnread: true,
    pullRequest: { repo: 'example-repo', number: 404, more: 3 },
  },
  {
    title: 'Short',
    tools: 6,
    preview: 'Placeholder preview text for a card with a long repository name.',
    messageCount: 124,
    lastActivityTs: minutes(4),
    participants: crowd,
    pullRequest: { repo: 'example-very-long-repository-name', number: 5, more: 13 },
  },
];

const laterSample = (sample: Partial<Sample> & { title: string }): Sample => ({
  preview: 'The latest notes are ready to review.',
  messageCount: 4,
  lastActivityTs: minutes(36),
  ...sample,
});
const schedule = 'Every weekday at 09:00';
const trigger = 'Watch for new release notes in the documentation project';
const laterSamples = [
  laterSample({
    title: 'Snoozed · Inventory follow-up',
    snoozedUntilTs: days(-2),
    scheduled: schedule,
    trigger,
  }),
  laterSample({ title: 'Scheduled · Daily build digest', scheduled: schedule }),
  laterSample({ title: 'Triggered · Release notes', trigger }),
  laterSample({ title: 'Unread · Daily metrics', scheduled: schedule, isUnread: true }),
  laterSample({ title: 'Unread · Documentation watch', trigger, isUnread: true }),
  laterSample({ title: 'Resolved · First draft', isResolved: true, scheduled: schedule, trigger }),
  laterSample({ title: 'Scheduled and triggered · Changelog', scheduled: schedule, trigger }),
  laterSample({ title: 'Open · Planning notes' }),
];

// The pull request plugin's chips, drawn as its styles.css draws them: a row that keeps its size
// (`flex: none`), so on a phone the card's last row can run out of room.
const chipStyle = {
  boxSizing: 'border-box',
  display: 'inline-flex',
  flex: 'none',
  alignItems: 'center',
  padding: '0.1rem 0.4rem',
  border: '1px solid currentColor',
  borderRadius: 9999,
  fontSize: '0.75rem',
  lineHeight: 1.4,
  whiteSpace: 'nowrap',
} as const;

function PullRequestChips({ repo, number, more }: { repo: string; number: number; more?: number }) {
  return (
    <span
      data-fixture-plugin-chips=""
      style={{ display: 'inline-flex', flex: 'none', alignItems: 'center', gap: 4 }}
    >
      <span style={chipStyle}>
        <span style={{ overflow: 'hidden', maxInlineSize: '12ch', textOverflow: 'ellipsis' }}>
          {repo}
        </span>
        &nbsp;#{number}
      </span>
      {more ? <span style={chipStyle}>+{more}</span> : null}
    </span>
  );
}

const chipsOf = ({ pullRequest }: Sample) => pullRequest && <PullRequestChips {...pullRequest} />;

const toViewModel = (sample: Sample, index: number): CompactThreadCardViewModel => {
  const toolBadge = sample.tools
    ? `🔧 ${i18n.t('sharedUi.threadPreviews.tools', { count: sample.tools })} · `
    : '';
  return {
    id: { roomId: '!personal:example.org', threadRootId: `$thread-${index}` },
    titleText: sample.title,
    displayTitleText: sample.title,
    previewText: `Mind: ${toolBadge}${sample.preview}`,
    messageCount: sample.messageCount,
    messageCountLabel: getCompactThreadMessageCountLabel(
      sample.messageCount,
      i18n.t,
      i18n.language
    ),
    messageCountText: formatCompactThreadMessageCount(sample.messageCount, i18n.language),
    attentionState: sample.isResolved
      ? 'resolved'
      : sample.isStreaming
        ? 'streaming'
        : 'needs-attention',
    attentionStatusText: '',
    participants: sample.participants ?? [mind],
    tags: sample.tags ?? [],
    isResolved: sample.isResolved === true,
    resolvedByDisplayName: sample.isResolved ? 'Mara' : undefined,
    isUnread: sample.isUnread === true,
    isStreaming: sample.isStreaming === true,
    scheduledDisplayText: sample.scheduled,
    snoozedUntilTs: sample.snoozedUntilTs,
    scheduledTaskLabel: sample.scheduled ? `Next task ${sample.scheduled}` : undefined,
    ...(sample.trigger && {
      triggerDisplayText: sample.trigger,
      triggerLabel: `Active trigger: ${sample.trigger}`,
    }),
    lastActivityTs: sample.lastActivityTs,
    lastActivityTitle: new Date(sample.lastActivityTs).toLocaleString(i18n.language),
  };
};

const openThread = (threadRootId: string) => {
  document.body.dataset.openedThread = threadRootId;
};

function Fixture() {
  const [items, setItems] = useState(
    params.has('later') ? laterSamples : params.has('crowded') ? crowdedSamples : samples
  );
  const listRef = useRef<HTMLDivElement>(null);
  useCompactCardSwipeList(listRef);
  const setResolved = (index: number, isResolved: boolean) =>
    setItems((current) =>
      current.map((item, itemIndex) => (itemIndex === index ? { ...item, isResolved } : item))
    );

  return (
    <Box className={css.View} data-compact-room-view="true" style={{ flex: 'none' }}>
      {/* The phone's top bar shows this field over the room. */}
      {params.has('crowded') && <CommandPaletteSearchField />}
      <Box ref={listRef} className={SwipeList} direction="Column" gap="100" shrink="No">
        {items.map(toViewModel).map((viewModel, index) => (
          <div key={viewModel.id.threadRootId} className={css.CardShell}>
            <CompactCardSwipe
              enabled
              resolved={viewModel.isResolved}
              label={i18n.t(viewModel.isResolved ? 'threadActions.reopen' : 'thread.resolve')}
              onSwipe={(wasResolved) => setResolved(index, !wasResolved)}
            >
              <CompactThreadCard
                viewModel={viewModel}
                onClick={openThread}
                badges={chipsOf(items[index]!)}
              />
              <div className={css.CardAction}>
                <IconButton
                  className={css.CardQuickAction}
                  size="300"
                  variant="Secondary"
                  fill="None"
                  radii="300"
                  aria-label="Resolve"
                >
                  <Icon size="100" src={Icons.Check} />
                </IconButton>
                <IconButton
                  className={css.CardQuickAction}
                  size="300"
                  variant="Secondary"
                  fill="None"
                  radii="300"
                  aria-label="Pin"
                >
                  <Icon size="100" src={Icons.Pin} />
                </IconButton>
                <IconButton
                  className={css.CardMenuButton}
                  size="300"
                  variant="Secondary"
                  fill="None"
                  radii="300"
                  aria-label="More options"
                >
                  <Icon size="100" src={Icons.HorizontalDots} />
                </IconButton>
              </div>
            </CompactCardSwipe>
          </div>
        ))}
      </Box>
    </Box>
  );
}

const columnSections: CompactThreadSection[] = [
  { id: 'needsYou', rootIds: Array.from({ length: 24 }, (_, index) => String(index)) },
  { id: 'working', rootIds: ['24'] },
  { id: 'done', rootIds: ['25'] },
];
const columnSample = laterSample({ title: 'Example discussion' });

function ColumnsFixture() {
  const [folded, setFolded] = useState<CompactThreadSectionId[]>([]);
  const [resolvedId, setResolvedId] = useState<string>();
  return (
    <div className={css.ViewColumns} style={{ blockSize: '300px' }}>
      <CompactThreadColumns
        sections={columnSections}
        folded={folded}
        onToggleFold={(id) =>
          setFolded((closed) =>
            closed.includes(id) ? closed.filter((item) => item !== id) : [...closed, id]
          )
        }
        onReorder={() => undefined}
        renderCard={(id) => {
          const isResolved = resolvedId === id;
          const viewModel = toViewModel({ ...columnSample, isResolved }, Number(id));
          return (
            <div key={id} className={css.CardShell}>
              <CompactCardSwipe
                enabled
                resolved={isResolved}
                label={i18n.t(isResolved ? 'threadActions.reopen' : 'thread.resolve')}
                onSwipe={(wasResolved) => setResolvedId(wasResolved ? undefined : id)}
              >
                <CompactThreadCard viewModel={viewModel} onClick={openThread} />
              </CompactCardSwipe>
            </div>
          );
        }}
      />
    </div>
  );
}

void i18n.changeLanguage(params.get('lang') ?? 'en').then(async () => {
  createRoot(document.getElementById('root')!).render(
    params.has('columns') ? <ColumnsFixture /> : <Fixture />
  );
  await document.fonts.ready;
  document.body.dataset.fixtureReady = 'true';
});
