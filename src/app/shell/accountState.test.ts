// @vitest-environment jsdom
import { isDeepStrictEqual } from 'node:util';
import { setFileScope } from '@vanilla-extract/css/fileScope';
import type { createStore as CreateStore } from 'jotai';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ActiveCall } from '../calls/callStore';
import type { DetachedDictationSend } from '../composer/roomInputDrafts';
import type { VoiceCaptureSession } from '../composer/voice/voiceCaptureSession';

// Every atom the app makes while its modules load, with the stack that made it. Atoms made later
// (families, per-account factories) are keyed by what they are made for and not followed here.
const made = vi.hoisted(() => [] as { atom: object; stack: string }[]);

vi.mock('jotai', async (importOriginal) => {
  const jotai = await importOriginal<typeof import('jotai')>();
  const recordingAtom = (...args: unknown[]): object => {
    const created = (jotai.atom as (...params: unknown[]) => object)(...args);
    made.push({ atom: created, stack: new Error().stack ?? '' });
    return created;
  };
  return { ...jotai, atom: recordingAtom };
});

/**
 * Modules whose atoms all outlive an account (device-wide settings, a count the mounted pages
 * keep), and why. A module that holds anything else lists its kept atoms one by one in `keptAtoms`
 * below. Every file makes its module-level atoms with jotai's `atom` alone (the lint rule bans the
 * factories this recording would miss).
 */
const KEPT_MODULES: Record<string, string> = {
  'src/app/preferences/settings.ts': "this device's app settings, saved in localStorage",
  'src/app/emoji/emojiSkinTone.ts': "this device's emoji skin tone, saved in localStorage",
  'src/app/event-store/engine/prefetchSettings.ts':
    "this device's MindRoom settings, saved in localStorage",
  'src/app/preferences/voiceMessageSettings.ts':
    "this device's voice message speed and volume, saved in localStorage",
  'src/app/composer/voice/savedVoiceDraft.ts':
    'tracks restore state by user ID, so a different user never uses the previous restore',
  'src/app/room/threadLayout.ts':
    'how the thread column shows on this device, beside the messages or filling the page, saved in localStorage',
  'src/app/theme/useTheme.ts':
    "the deployment's default theme, from its config.json, and the theme the command palette shows for a look, cleared as its page leaves",
  // Not reset by the forget: it runs before the cleanups of the pages below the account's root,
  // whose own -1s would then take the count below 0.
  'src/app/navigation/useEdgeSwipeBack.ts':
    'counts the back swipes of the pages shown, each taken back as its page goes',
  'src/app/navigation/conversationView.ts':
    'lists the conversation views shown, each taken out as its view goes or hides',
};

// The importer of the app: every module under src/app/, keyed by its path from the root.
const APP_MODULES = import.meta.glob([
  '/src/app/**/*.{ts,tsx}',
  '!/src/app/**/*.test.*',
  '!/src/app/**/__tests__/**',
  '!/src/app/**/test-utils/**',
  '!/src/app/**/*.css.ts',
  '!/src/app/**/*.d.ts',
]);

type AtomWrite = (get: unknown, set: (atom: unknown, value: unknown) => void) => unknown;
type PrimitiveAtom = { init: unknown; write: AtomWrite; toString(): string };

const isPrimitive = (atom: object): atom is PrimitiveAtom => 'init' in atom;

/** The module whose top-level code made the atom: the first stack frame outside any function. */
const madeBy = (stack: string): string | undefined => {
  for (const line of stack.split('\n')) {
    const frame = /^\s*at (\S*\/src\/app\/\S+?\.tsx?):\d+:\d+$/.exec(line);
    if (frame?.[1]) return frame[1].slice(frame[1].indexOf('src/app/'));
  }
  return undefined;
};

type Loaded = {
  primitives: { atom: PrimitiveAtom; module: string }[];
  createStore: typeof CreateStore;
  state: typeof import('./accountState');
  drafts: typeof import('../composer/roomInputDrafts');
  liveCapture: typeof import('../composer/capture/liveCapture');
  startLiveDictation: typeof import('../composer/dictation/startLiveDictation');
  typing: typeof import('../matrix/state/typingMembers');
  calls: typeof import('../calls/callStore');
  agentCaller: typeof import('../calls/agent/agentCaller');
  settings: typeof import('../preferences/settings');
  membersDrawer: typeof import('../members/useMembersDrawer');
  spaceTabs: typeof import('../sidebar/rail/SpaceTabs');
  tourState: typeof import('../navigation/tourState');
};

let loaded: Loaded;

// Loads every app module one at a time: about a minute on a busy machine, and over two at a load
// of 700, so the hook gets ten.
beforeAll(async () => {
  // Style modules register their classes under a file scope, which the build plugin sets.
  setFileScope('src/app/shell/accountState.test.ts', 'mindroom-client');
  const failed: string[] = [];
  // One at a time: loading modules of an import cycle side by side can read a binding of the
  // cycle before it is set.
  for (const [path, load] of Object.entries(APP_MODULES)) {
    // eslint-disable-next-line no-await-in-loop
    await load().catch((error: unknown) => {
      failed.push(`${path}: ${String(error)}`);
    });
  }
  // A module that cannot load here could make atoms nobody checks.
  expect(failed).toEqual([]);
  const primitives = made.flatMap(({ atom, stack }) => {
    const module = madeBy(stack);
    return isPrimitive(atom) && module ? [{ atom, module }] : [];
  });
  loaded = {
    primitives,
    createStore: (await import('jotai')).createStore,
    state: await import('./accountState'),
    drafts: await import('../composer/roomInputDrafts'),
    liveCapture: await import('../composer/capture/liveCapture'),
    startLiveDictation: await import('../composer/dictation/startLiveDictation'),
    typing: await import('../matrix/state/typingMembers'),
    calls: await import('../calls/callStore'),
    agentCaller: await import('../calls/agent/agentCaller'),
    settings: await import('../preferences/settings'),
    membersDrawer: await import('../members/useMembersDrawer'),
    spaceTabs: await import('../sidebar/rail/SpaceTabs'),
    tourState: await import('../navigation/tourState'),
  };
}, 600_000);

/**
 * Atoms of a module that holds account state too, kept on purpose one by one, and why; any other
 * atom of the module is checked.
 */
const keptAtoms = (): Map<object, string> =>
  new Map<object, string>([
    [
      loaded.drafts.pendingVoiceSendDraftAtom,
      'names the account that recorded it: no other account sends it, its own can retry',
    ],
    [
      loaded.drafts.threadViewVoiceComposersAtom,
      'lists the mounted thread views, each taken out as its composer goes',
    ],
    [
      loaded.liveCapture.liveCaptureCapsulesShownAtom,
      'counts the composers showing the live capture, each taken out as it goes',
    ],
    [
      loaded.liveCapture.captureDiscardsInFlightAtom,
      'counts the Discards still deleting a disk copy, each taken out as its deletion settles',
    ],
    [
      loaded.startLiveDictation.dictationRestoresAtom,
      'keyed by session ID: tracks dictation restore state and resets via account guard on switch',
    ],
    [loaded.membersDrawer.phoneDrawerOpenAtom, "keyed by user ID: each account's own drawer"],
    [
      loaded.spaceTabs.openFoldersAtom,
      "keyed by folder ID, random for each folder of one account's rail",
    ],
    [
      loaded.tourState.tourOfferAnsweredAtom,
      'keyed by session ID: an account switched back to keeps its answer to the tour offer',
    ],
    [
      loaded.tourState.dismissedTipsSessionAtom,
      'keyed by session ID: an account switched back to keeps its dismissed contextual tips',
    ],
  ]);

const isKept = ({ atom, module }: { atom: object; module: string }) =>
  module in KEPT_MODULES || keptAtoms().has(atom);

const describeAtom = ({ atom, module }: { atom: PrimitiveAtom; module: string }) =>
  `${module} (${atom.toString()})`;

/**
 * A value of the same kind as `init` with something of the last account in it: an entry more in
 * a list, set, map or object, the other boolean, a marker in place of nothing.
 */
const leftBehind = (init: unknown, module: string): unknown => {
  const marker = `left by ${module}`;
  if (Array.isArray(init)) return [...(init as unknown[]), marker];
  if (init instanceof Set) return new Set([...init, marker]);
  if (init instanceof Map) return new Map([...init, [marker, marker]]);
  if (typeof init === 'boolean') return !init;
  if (typeof init === 'number') return init + 1;
  if (typeof init === 'string') return `${init}${marker}`;
  if (init && typeof init === 'object') return { ...init, [marker]: marker };
  return { leftBy: module };
};

/** Puts a value straight into a primitive atom, past the reducer its own write may be. */
const putValue = (store: ReturnType<typeof CreateStore>, atom: PrimitiveAtom, value: unknown) => {
  const { write } = atom;
  // The store writes an atom's own value when its write sets the atom itself.
  atom.write = (_get, set) => set(atom, value);
  try {
    store.set(atom as never, undefined as never);
  } finally {
    atom.write = write;
  }
};

const runningCall = () => {
  const leave = vi.fn(async () => undefined);
  const onEnded = vi.fn(async () => undefined);
  const active = {
    kind: 'room',
    call: { room: { roomId: '!call:example.org' }, leave },
    onEnded,
  } as unknown as ActiveCall;
  return { active, leave, onEnded };
};

describe('forgetAccountState', () => {
  it('finds the atoms the app makes at module level', () => {
    // A recording that broke (another jotai entry point, a changed stack format) finds nothing.
    const modules = new Set(loaded.primitives.map(({ module }) => module));
    expect(modules).toContain('src/app/calls/agent/agentCaller.ts');
    expect(modules).toContain('src/app/matrix/state/roomList.ts');
    expect(modules).toContain('src/app/sidebar/rail/SpaceTabs.tsx');
  });

  it('puts every module-level atom an account leaves behind back to where it started', () => {
    const { primitives, createStore, state, drafts, typing, calls, liveCapture } = loaded;
    const store = createStore();
    const forgotten = primitives.filter((entry) => !isKept(entry));
    // Each atom first holds something of the last account, so a forget that writes back what it
    // finds, or a reset that keeps old entries, leaves it there. Those whose forget reads them
    // hold a value of the shape it reads; every other one gets an entry of its own.
    store.set(typing.roomIdToTypingMembersAtom, {
      type: 'PUT',
      roomId: '!room:example.org',
      userId: '@agent:example.org',
      ts: Date.now(),
      isTyping: () => true,
    });
    store.set(calls.activeCallAtom, runningCall().active);
    const endRecording = vi.fn();
    store.set(liveCapture.liveCaptureAtom, {
      kind: 'voice',
      session: {
        reset: endRecording,
      } as unknown as VoiceCaptureSession,
    });
    const instructionMic = new AbortController();
    store.set(liveCapture.instructionMicAtom, instructionMic);
    const abortDetachedDictation = vi.fn();
    store.set(
      drafts.detachedDictationSendsAtom,
      new Map([
        [
          '!room:example.org',
          { abort: abortDetachedDictation } as unknown as DetachedDictationSend,
        ],
      ])
    );
    forgotten.forEach(({ atom, module }) => {
      if (isDeepStrictEqual(store.get(atom as never), atom.init)) {
        putValue(store, atom, leftBehind(atom.init, module));
      }
    });
    const left = (entry: (typeof forgotten)[number]) =>
      !isDeepStrictEqual(store.get(entry.atom as never), entry.atom.init);
    // Every atom must hold something else now, or the check below proves nothing for it.
    expect(forgotten.filter((entry) => !left(entry)).map(describeAtom)).toEqual([]);

    state.forgetAccountState(store);
    drafts.forgetComposerStateOfSession(store);

    // Each one is account state that the next account would see: list it in accountState.ts,
    // or add its module to KEPT_MODULES above with the reason it may outlive the account.
    expect(forgotten.filter(left).map(describeAtom)).toEqual([]);
    // The recording the account was making is ended at once, which frees the microphone.
    expect(endRecording).toHaveBeenCalledTimes(1);
    expect(abortDetachedDictation).toHaveBeenCalledTimes(1);
    expect(instructionMic.signal.aborted).toBe(true);
  });

  it('leaves the call and runs what follows its end', () => {
    const { createStore, state, calls } = loaded;
    const store = createStore();
    const { active, leave, onEnded } = runningCall();
    store.set(calls.activeCallAtom, active);
    store.set(calls.callPanelRoomAtom, '!shared:example.org');

    state.forgetAccountState(store);

    expect(leave).toHaveBeenCalledTimes(1);
    expect(onEnded).toHaveBeenCalledTimes(1);
    expect(store.get(calls.activeCallAtom)).toBeUndefined();
    expect(store.get(calls.callPanelRoomAtom)).toBeUndefined();
  });

  it("drops the account's reply targets and staged files, which are keyed by room alone", () => {
    const { createStore, drafts } = loaded;
    const store = createStore();
    const roomId = '!shared:example.org';
    store.set(drafts.roomIdToReplyDraftAtomFamily(roomId), {
      userId: '@agent:example.org',
      eventId: '$question',
      body: 'Question',
    });

    drafts.forgetComposerStateOfSession(store);

    expect(store.get(drafts.roomIdToReplyDraftAtomFamily(roomId))).toBeUndefined();
  });

  it("hides the last account's agent call notice and keeps this device's settings", () => {
    const { createStore, state, settings, agentCaller } = loaded;
    const store = createStore();
    const before = store.get(settings.settingsAtom);
    store.set(settings.settingsAtom, { ...before, isPeopleDrawer: !before.isPeopleDrawer });
    store.set(agentCaller.agentCallFailureAtom, { error: 'homeserver', id: 1 });

    state.forgetAccountState(store);

    expect(store.get(agentCaller.agentCallFailureAtom)).toBeUndefined();
    expect(store.get(settings.settingsAtom).isPeopleDrawer).toBe(!before.isPeopleDrawer);
  });

  it('keeps no module on purpose that makes no atom any more', () => {
    const modules = new Set(loaded.primitives.map(({ module }) => module));
    expect(Object.keys(KEPT_MODULES).filter((module) => !modules.has(module))).toEqual([]);
  });
});
