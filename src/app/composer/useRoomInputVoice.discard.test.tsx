// @vitest-environment jsdom
import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { fakeActiveCall } from '../../test/utils/fakeActiveCall';
import { activeCallAtom, callStartingAtom } from '../calls/callStore';
import { hasActiveNativeIOSCapture, shouldUseNativeIOSMicrophone } from '../native/nativeAudio';
import * as liveVoice from './voice/startLiveVoiceRecording';
import { composersHoldUnsavedWork } from './roomInputDrafts';
import { useRoomInputVoice } from './useRoomInputVoice';
import { captureDiscardsInFlightAtom, liveCaptureAtom } from './capture/liveCapture';
import { createSessionId } from '../matrix/session/sessions';
import { dictationRestoresAtom } from './dictation/startLiveDictation';
import { voiceDraftRestoresAtom } from './voice/savedVoiceDraft';
import type { VoiceCaptureSession, VoiceCaptureSnapshot } from './voice/voiceCaptureSession';
import { createVoiceHold, VOICE_HOLD_MS } from '../shortcuts/voiceHold';

// A composer's own Discard, through the real recorder and question: confirmed, the recording ends
// at once, and the composer keeps the question up until the disk copy is gone too.

vi.unmock('../ui/glass/GlassPrimitives');
vi.mock('../matrix/hooks/useMediaConfig', () => ({ useMediaConfig: () => ({}) }));
vi.mock('../native/nativeAudio', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../native/nativeAudio')>()),
  shouldUseNativeIOSMicrophone: vi.fn(() => false),
  hasActiveNativeIOSCapture: vi.fn(() => false),
}));

const ROOM_ID = '!example:example.org';
const room = { roomId: ROOM_ID, name: 'Example room', getMembers: () => [] } as unknown as Room;
const HOMESERVER = 'https://example.org';
const mx = {
  getUserId: () => '@me:example.org',
  getHomeserverUrl: () => HOMESERVER,
  getRoom: () => room,
} as unknown as MatrixClient;

type VoiceKey = ReturnType<typeof useRoomInputVoice>['voiceKey'];

function Composer({ onVoiceKey }: { onVoiceKey?: (key: VoiceKey) => void }) {
  const voice = useRoomInputVoice({
    mx,
    composer: {
      getContext: () => ({
        roomId: ROOM_ID,
        room,
        threadId: undefined,
        replyDraft: undefined,
        threadingEnabled: true,
      }),
      snapshotText: () => [],
      resetText: vi.fn(),
      restoreText: vi.fn(),
      clearConsumedReply: vi.fn(),
    },
    attachments: {} as never,
    transport: {} as never,
    sessions: {} as never,
    stagedList: {} as never,
  });
  useEffect(() => onVoiceKey?.(voice.voiceKey), [onVoiceKey, voice.voiceKey]);
  return (
    <>
      {voice.renderRecorder(vi.fn())}
      {voice.microphone}
    </>
  );
}

const question = () => screen.queryByRole('dialog', { name: 'Discard voice recording?' });

const recordingSession = (elapsedMs: number, discard = () => Promise.resolve()) => {
  const snapshot: VoiceCaptureSnapshot = {
    phase: 'recording',
    elapsedMs,
    waveform: [0, 512, 1024],
    sampleCount: 3,
    canPause: true,
    errorMessage: undefined,
  };
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    canStop: () => true,
    discard,
  } as unknown as VoiceCaptureSession;
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.mocked(shouldUseNativeIOSMicrophone).mockReset().mockReturnValue(false);
  vi.mocked(hasActiveNativeIOSCapture).mockReset().mockReturnValue(false);
});

it.each([9_999, 10_000])(
  'discards a %i ms recording without losing reload protection',
  async (elapsedMs) => {
    // Treats attached elements as laid out, so the real focus trap finds its controls in jsdom.
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function rects(
      this: HTMLElement
    ) {
      return (this.isConnected ? [{}] : []) as unknown as DOMRectList;
    });
    let removed!: () => void;
    const discard = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          removed = resolve;
        })
    );
    const store = createStore();
    store.set(liveCaptureAtom, {
      kind: 'voice',
      session: recordingSession(elapsedMs, discard),
    });
    render(
      <Provider store={store}>
        <Composer />
      </Provider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Discard voice recording' }));
    if (elapsedMs === 10_000) {
      expect(discard).not.toHaveBeenCalled();
      await waitFor(() => expect(question()?.contains(document.activeElement)).toBe(true));
      fireEvent.click(within(question()!).getByRole('button', { name: 'Discard' }));
    }
    expect(discard).toHaveBeenCalledOnce();
    expect(store.get(liveCaptureAtom)).toBeUndefined();

    // The recording is gone from the account; its disk copy is not yet. A reload would offer it
    // again, so the question stays and the app still holds unsaved work.
    await act(async () => undefined);
    expect(question() !== null).toBe(elapsedMs === 10_000);
    expect(screen.queryByRole('button', { name: 'Discard voice recording' })).toBeNull();
    expect(store.get(captureDiscardsInFlightAtom)).toBe(1);
    expect(composersHoldUnsavedWork(store)).toBe(true);

    await act(async () => removed());
    expect(question()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Discard voice recording' })).toBeNull();
    expect(composersHoldUnsavedWork(store)).toBe(false);
  }
);

it('starts a new recording with the voice key while a short discard deletes from disk', async () => {
  const store = createStore();
  store.set(voiceDraftRestoresAtom, new Map([[mx.getUserId()!, null]]));
  let finishDelete!: () => void;
  const deletion = new Promise<void>((resolve) => {
    finishDelete = resolve;
  });
  store.set(liveCaptureAtom, { kind: 'voice', session: recordingSession(9_999, () => deletion) });
  const next = recordingSession(0);
  const start = vi.spyOn(liveVoice, 'startLiveVoiceRecording').mockImplementation((targetStore) => {
    targetStore.set(liveCaptureAtom, { kind: 'voice', session: next });
    return Promise.resolve(true);
  });
  let voiceKey!: VoiceKey;
  render(
    <Provider store={store}>
      <Composer
        onVoiceKey={(key) => {
          voiceKey = key;
        }}
      />
    </Provider>
  );

  const discardButton = { name: 'Discard voice recording' };
  fireEvent.click(screen.getByRole('button', discardButton));
  expect(question()).toBeNull();
  expect(store.get(captureDiscardsInFlightAtom)).toBe(1);
  expect(voiceKey.active()).toBe(false);
  expect(voiceKey.phase()).toBe('none');

  const hold = createVoiceHold({
    delayMs: VOICE_HOLD_MS,
    schedule: () => () => undefined,
    resolve: () => ({ ...voiceKey, hasContent: () => false, send: vi.fn(), focus: vi.fn() }),
    sendPending: () => false,
  });
  act(() => {
    hold.keyDown(false);
    expect(hold.keyUp()).toBe(true);
  });
  expect(start).toHaveBeenCalledOnce();
  expect(voiceKey.active()).toBe(true);
  expect(voiceKey.phase()).toBe('recording');
  expect(store.get(captureDiscardsInFlightAtom)).toBe(1);

  await act(async () => finishDelete());
  expect(store.get(captureDiscardsInFlightAtom)).toBe(0);
  expect(store.get(liveCaptureAtom)?.session).toBe(next);
  expect(screen.queryByRole('button', discardButton)).not.toBeNull();
});

it('keeps voice microphone disabled while dictationRestoresAtom is still in flight', () => {
  const store = createStore();
  const userId = '@me:example.org';
  const sessionId = createSessionId(HOMESERVER, userId);
  store.set(voiceDraftRestoresAtom, new Map([[userId, null]]));
  store.set(dictationRestoresAtom, new Map([[sessionId, new Promise<void>(() => undefined)]]));

  render(
    <Provider store={store}>
      <Composer />
    </Provider>
  );

  const mic = screen.getByRole<HTMLButtonElement>('button', { name: 'Record voice message' });
  expect(mic.disabled).toBe(true);

  act(() => {
    store.set(dictationRestoresAtom, new Map([[sessionId, null]]));
  });
  expect(mic.disabled).toBe(false);
});

it.each([true, false])(
  'only disables the voice microphone during calls in native mode (%s)',
  (native) => {
    vi.mocked(shouldUseNativeIOSMicrophone).mockReturnValue(native);
    const store = createStore();
    const userId = '@me:example.org';
    store.set(voiceDraftRestoresAtom, new Map([[userId, null]]));
    render(
      <Provider store={store}>
        <Composer />
      </Provider>
    );
    const microphone = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Record voice message',
    });
    expect(microphone.disabled).toBe(false);
    act(() => store.set(callStartingAtom, { roomId: ROOM_ID }));
    expect(microphone.disabled).toBe(native);
    const { active, setPhase } = fakeActiveCall();
    act(() => {
      store.set(activeCallAtom, active);
      store.set(callStartingAtom, undefined);
    });
    expect(microphone.disabled).toBe(native);
    act(() => setPhase('failed'));
    expect(microphone.disabled).toBe(false);
    const start = vi.spyOn(liveVoice, 'startLiveVoiceRecording').mockResolvedValue(true);
    fireEvent.click(microphone);
    expect(start).toHaveBeenCalledOnce();
    expect(store.get(activeCallAtom)).toBe(active);
  }
);

it('blocks native voice Resume during a call but allows it once the call fails', () => {
  vi.mocked(hasActiveNativeIOSCapture).mockReturnValue(true);
  const store = createStore();
  const snapshot: VoiceCaptureSnapshot = {
    phase: 'paused',
    elapsedMs: 32_000,
    waveform: [],
    sampleCount: 0,
    canPause: true,
    errorMessage: undefined,
  };
  const resume = vi.fn(() => true);
  store.set(liveCaptureAtom, {
    kind: 'voice',
    session: {
      getSnapshot: () => snapshot,
      subscribe: () => () => undefined,
      resume,
    } as unknown as VoiceCaptureSession,
  });
  render(
    <Provider store={store}>
      <Composer />
    </Provider>
  );
  const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Resume voice recording' });
  expect(button.disabled).toBe(false);
  act(() => store.set(callStartingAtom, { roomId: ROOM_ID }));
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  expect(resume).not.toHaveBeenCalled();
  const { active, setPhase } = fakeActiveCall();
  act(() => {
    store.set(activeCallAtom, active);
    store.set(callStartingAtom, undefined);
  });
  expect(button.disabled).toBe(true);
  act(() => setPhase('failed'));
  expect(button.disabled).toBe(false);
  fireEvent.click(button);
  expect(resume).toHaveBeenCalledOnce();
});
