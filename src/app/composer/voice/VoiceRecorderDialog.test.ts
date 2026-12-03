import React, { createRef } from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { Room } from 'matrix-js-sdk';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceRecorderComposer, VoiceRecorderComposerHandle } from './VoiceRecorderDialog';
import { pendingVoiceSendDraftAtom, type PendingVoiceSendContext } from '../roomInputDrafts';
import {
  captureDiscardsInFlightAtom,
  discardLiveCapture,
  liveCaptureAtom,
} from '../capture/liveCapture';
import * as captureJournal from '../capture/captureJournal';
import { startLiveVoiceRecording } from './startLiveVoiceRecording';

const TEST_ROOM_ID = '!room:example.org';

const createTestSendContext = (): PendingVoiceSendContext => ({
  ownerSessionId: '@me:example.org',
  roomId: TEST_ROOM_ID,
  room: { roomId: TEST_ROOM_ID, name: TEST_ROOM_ID } as unknown as Room,
  threadId: undefined,
  replyDraft: undefined,
  threadingEnabled: true,
  signalBridgedRoom: false,
});

// One store for each test: the account's recording lives in it, not in a composer.
let store: ReturnType<typeof createStore>;
const renderInProvider = (element: React.ReactElement) =>
  React.createElement(Provider, { store }, element);
/** Presses the mic: the recorder mounts for the recording, it does not start one. */
const startRecording = (elapsedMs?: number) =>
  act(async () => {
    if (elapsedMs !== undefined)
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    await startLiveVoiceRecording(store, createTestSendContext());
    if (elapsedMs !== undefined) vi.advanceTimersByTime(elapsedMs);
  });

type Listener = (event: Event) => void;

class MockMediaStreamTrack {
  stop = vi.fn();
}

class MockMediaStream {
  track = new MockMediaStreamTrack();

  getTracks() {
    return [this.track];
  }
}

class MockMediaRecorder {
  static isTypeSupported = vi.fn(() => true);

  state: RecordingState = 'inactive';

  mimeType = 'audio/ogg;codecs=opus';

  private listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
    if (!listener) return;
    const fn =
      typeof listener === 'function' ? listener : (event: Event) => listener.handleEvent(event);
    const current = this.listeners.get(type) ?? new Set<Listener>();
    current.add(fn);
    this.listeners.set(type, current);
  }

  start() {
    this.state = 'recording';
  }

  pause() {
    this.state = 'paused';
  }
  resume() {
    this.state = 'recording';
  }

  stop() {
    this.state = 'inactive';
    this.listeners.get('dataavailable')?.forEach((listener) =>
      listener({
        data: new Blob(['voice'], { type: this.mimeType }),
      } as BlobEvent)
    );
    this.listeners.get('stop')?.forEach((listener) => listener(new Event('stop')));
  }
}

const setupSupportedRecorder = () => {
  vi.stubGlobal('window', {
    isSecureContext: true,
  });
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: vi.fn(async () => new MockMediaStream()),
    },
  });
  vi.stubGlobal('MediaRecorder', MockMediaRecorder);
};

vi.mock('folds', () => {
  const Wrapper = ({ children, ...props }: { children?: React.ReactNode }) =>
    React.createElement('div', props, children);
  const Button = ({
    children,
    onClick,
    ref,
    ...props
  }: { children?: React.ReactNode; onClick?: () => void } & {
    ref?: React.Ref<HTMLButtonElement>;
  }) => React.createElement('button', { ...props, onClick, ref }, children);

  return {
    Box: Wrapper,
    Button,
    Dialog: Wrapper,
    Icon: (props: Record<string, unknown>) => React.createElement('span', props),
    IconButton: Button,
    Icons: new Proxy(
      {},
      {
        get: (_target, key) => String(key),
      }
    ),
    Line: (props: Record<string, unknown>) => React.createElement('hr', props),
    Overlay: ({ children, open }: { children?: React.ReactNode; open?: boolean }) =>
      open ? React.createElement('div', null, children) : null,
    OverlayBackdrop: Wrapper,
    OverlayCenter: Wrapper,
    Spinner: (props: Record<string, unknown>) => React.createElement('span', props),
    Text: Wrapper,
    // Icon buttons name themselves in tooltips; render only the trigger.
    Tooltip: () => null,
    TooltipProvider: ({ children }: { children: (triggerRef: () => void) => React.ReactNode }) =>
      children(() => undefined),
    config: {
      space: new Proxy(
        {},
        {
          get: () => '0px',
        }
      ),
    },
  };
});

// FocusTrap from focus-trap-react needs DOM focus management that
// react-test-renderer doesn't provide. The real library: (a) snapshots the
// `onDeactivate` callback at first mount and invokes it on every trap
// teardown (including unmount), and (b) calls `clickOutsideDeactivates` and
// `escapeDeactivates` per-event during event handling. Model BOTH so tests
// can distinguish user-defer intent (predicates) from teardown
// (onDeactivate) — that distinction is the load-bearing assumption of
// VoiceRecorderDialog's defer-dismissal feature.
type FocusTrapOptionsCapture = {
  onDeactivate?: () => void;
  clickOutsideDeactivates?: ((event: MouseEvent) => boolean) | boolean;
  escapeDeactivates?: ((event: KeyboardEvent) => boolean) | boolean;
};
const focusTrapState: {
  // Always reflects the options of the most recently mounted trap.
  latest?: FocusTrapOptionsCapture;
} = {};
// The places notices show in bring their styles; only whether something covers the page is read.
vi.mock('../../ui/noticeSlots', async () => ({
  coverNoticeSlotAtom: (await import('jotai')).atom(null),
}));
vi.mock('focus-trap-react', () => {
  const FocusTrapMock: React.FC<{
    children: React.ReactNode;
    focusTrapOptions?: FocusTrapOptionsCapture;
  }> = ({ children, focusTrapOptions }) => {
    // Snapshot at mount, just like the real library.
    const initialOptionsRef = React.useRef(focusTrapOptions);
    focusTrapState.latest = focusTrapOptions;
    React.useEffect(
      () => () => {
        // Unmount fires the SNAPSHOT-time onDeactivate, matching the real
        // focus-trap-react closure-capture semantics. Tests rely on this
        // to verify that VoiceRecorderDialog does not depend on
        // onDeactivate for defer intent.
        initialOptionsRef.current?.onDeactivate?.();
      },
      []
    );
    return React.createElement('div', null, children);
  };
  return { FocusTrap: FocusTrapMock };
});

vi.mock('./VoiceRecordingCapsule.css', () => ({
  Capsule: 'Capsule',
  CapsuleStacked: 'CapsuleStacked',
  Container: 'Container',
  Control: 'Control',
  ControlBusy: 'ControlBusy',
  ControlsRow: 'ControlsRow',
  HiddenStatus: 'HiddenStatus',
  Timer: 'Timer',
}));

vi.mock('../../messages/content/voice/VoiceWaveform.css', () => ({
  Bar: 'Bar',
  BarActive: 'BarActive',
  BarCompact: 'BarCompact',
  BarCompactUnrecorded: 'BarCompactUnrecorded',
  CompactLine: 'CompactLine',
  Svg: 'Svg',
  SvgCompact: 'SvgCompact',
  Waveform: 'Waveform',
  WaveformCompact: 'WaveformCompact',
  WaveformDimmed: 'WaveformDimmed',
  WaveformSeek: 'WaveformSeek',
}));

vi.mock('../../lib/dom', () => ({
  pauseAllMediaElements: vi.fn(),
}));

describe('VoiceRecorderComposer', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {
      isSecureContext: true,
    });
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('MediaRecorder', undefined);
    store = createStore();
  });

  afterEach(() => {
    void discardLiveCapture(store);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('sends the live recording when a draft for another thread is restored', async () => {
    setupSupportedRecorder();
    const recorderRef = createRef<VoiceRecorderComposerHandle>();
    const destination = { ...createTestSendContext(), threadId: '$thread-b' };
    const onSendRecording = vi.fn();
    const props = {
      ref: recorderRef,
      ownsPendingVoiceDraft: false,
      onRetryRequest: vi.fn(),
      onSendRecording,
      getSendContext: () => destination,
    };
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(renderInProvider(React.createElement(VoiceRecorderComposer, props)));
    });
    expect(store.get(liveCaptureAtom)).toBeUndefined();
    await startRecording();

    const restoredDraft = {
      file: new File(['older'], 'older.ogg', { type: 'audio/ogg' }),
      duration: 900,
      errorMessage: 'Upload failed',
      context: { ...destination, threadId: '$thread-a' },
    };
    await act(async () => store.set(pendingVoiceSendDraftAtom, restoredDraft));
    await act(async () => {
      expect(await recorderRef.current?.send()).toBe(true);
    });

    expect(onSendRecording).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: 'audio/ogg;codecs=opus' }),
      expect.any(Number),
      undefined,
      destination
    );
    expect(store.get(liveCaptureAtom)).toBeUndefined();
    expect(store.get(pendingVoiceSendDraftAtom)).toBe(restoredDraft);
    renderer.unmount();
  });

  it('shows retry-first upload failure controls and keeps the capsule mounted', async () => {
    setupSupportedRecorder();
    const onRetryRequest = vi.fn();
    const onSendRecording = vi.fn().mockRejectedValueOnce(new Error('upload failed'));
    const recorderRef = createRef<VoiceRecorderComposerHandle>();
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = create(
        renderInProvider(
          React.createElement(VoiceRecorderComposer, {
            ref: recorderRef,
            onRetryRequest,
            onSendRecording,
            getSendContext: createTestSendContext,
            ownsPendingVoiceDraft: true,
          })
        )
      );
    });

    await startRecording();
    await act(async () => {
      await recorderRef.current?.send();
    });

    const rendered = JSON.stringify(renderer.toJSON());
    expect(rendered).toContain('Voice send failed');
    expect(rendered).toContain('upload failed');
    expect(rendered).toContain('Your recording is still saved.');
    expect(rendered).toContain('Retry');
    expect(rendered).toContain('Discard');
    expect(
      renderer.root.findAllByProps({ 'aria-label': 'Retry sending voice recording' })
    ).toHaveLength(0);

    const retryButton = renderer.root
      .findAllByType('button')
      .find((button) => button.props.children === 'Retry');
    await act(async () => {
      retryButton?.props.onClick();
    });
    expect(onRetryRequest).toHaveBeenCalledOnce();
    expect(onSendRecording).toHaveBeenCalledOnce();

    renderer.unmount();
  });

  it.each(['recording', 'paused'])('confirms discard without stopping a %s', async (phase) => {
    setupSupportedRecorder();
    const ref = createRef<VoiceRecorderComposerHandle>();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        renderInProvider(
          React.createElement(VoiceRecorderComposer, {
            ref,
            ownsPendingVoiceDraft: true,
            onRetryRequest: vi.fn(),
            onSendRecording: vi.fn(),
            getSendContext: createTestSendContext,
          })
        )
      );
    });
    await startRecording(10_000);
    const click = async (name: string) => {
      await act(async () => {
        renderer.root
          .findByType(VoiceRecorderComposer)
          .findAllByType('button')
          .find((button) => button.props['aria-label'] === name || button.props.children === name)!
          .props.onClick();
      });
    };
    if (phase === 'paused') await click('Pause voice recording');
    await click('Discard voice recording');
    expect(JSON.stringify(renderer.toJSON())).toContain('Discard voice recording?');
    expect(ref.current?.phase()).toBe(phase);
    // Send does nothing behind the question.
    await act(async () => {
      expect(await ref.current?.send()).toBe(false);
    });
    await click('Cancel');
    expect(ref.current?.phase()).toBe(phase);
    expect(store.get(liveCaptureAtom)).toBeDefined();
    await click('Discard voice recording');
    await click('Discard');
    expect(ref.current?.phase()).toBe('idle');
    expect(store.get(liveCaptureAtom)).toBeUndefined();
    renderer.unmount();
  });

  it('confirms before discarding a pending failed recording', async () => {
    setupSupportedRecorder();
    const onSendRecording = vi.fn().mockRejectedValueOnce(new Error('upload failed'));
    const recorderRef = createRef<VoiceRecorderComposerHandle>();
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = create(
        renderInProvider(
          React.createElement(VoiceRecorderComposer, {
            ref: recorderRef,
            onRetryRequest: vi.fn(),
            onSendRecording,
            getSendContext: createTestSendContext,
            ownsPendingVoiceDraft: true,
          })
        )
      );
    });

    await startRecording(10_000);
    await act(async () => {
      await recorderRef.current?.send();
    });

    const findRetryDialogDiscard = () =>
      renderer.root.findAllByType('button').find((button) => button.props.children === 'Discard');
    await act(async () => {
      findRetryDialogDiscard()?.props.onClick();
    });

    expect(store.get(pendingVoiceSendDraftAtom)).toBeDefined();
    const afterFirstDiscard = JSON.stringify(renderer.toJSON());
    // The retry overlay must hide while the discard confirmation is open so
    // the dialogs do not visually stack.
    expect(afterFirstDiscard).not.toContain('Voice send failed');
    expect(afterFirstDiscard).toContain('Discard voice recording?');
    expect(afterFirstDiscard).toContain(
      'This recording has not been sent. Discard it permanently?'
    );

    const cancelButton = renderer.root
      .findAllByType('button')
      .find((button) => button.props.children === 'Cancel');
    await act(async () => {
      cancelButton?.props.onClick();
    });
    expect(JSON.stringify(renderer.toJSON())).toContain('Voice send failed');

    await act(async () => {
      findRetryDialogDiscard()?.props.onClick();
    });
    const confirmDiscard = renderer.root
      .findAllByType('button')
      .filter((button) => button.props.children === 'Discard')
      .at(-1);
    await act(async () => {
      confirmDiscard?.props.onClick();
    });

    expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
    expect(JSON.stringify(renderer.toJSON())).not.toContain('Discard voice recording?');

    renderer.unmount();
  });

  it.each(['Discard', 'Discard voice recording'])(
    'discards a pending 0:09 recording without confirmation from %s',
    async (label) => {
      const failureDialog = label === 'Discard';
      let finishDelete!: () => void;
      const deleteCapture = vi.spyOn(captureJournal, 'deleteCapture').mockReturnValue(
        new Promise<void>((resolve) => {
          finishDelete = resolve;
        })
      );
      const draft = {
        file: new File(['voice'], 'voice.ogg', { type: 'audio/ogg' }),
        duration: 9_999,
        recordingId: 'short-voice',
        context: createTestSendContext(),
        errorMessage: 'Upload failed',
      };
      store.set(pendingVoiceSendDraftAtom, draft);
      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(
          renderInProvider(
            React.createElement(VoiceRecorderComposer, {
              ownsPendingVoiceDraft: true,
              onRetryRequest: vi.fn(),
              onSendRecording: vi.fn(),
              getSendContext: createTestSendContext,
            })
          )
        );
      });
      if (!failureDialog) {
        expect(JSON.stringify(renderer.toJSON())).toContain('Voice send failed');
        const clickOutside = focusTrapState.latest?.clickOutsideDeactivates;
        await act(async () => {
          if (typeof clickOutside === 'function') clickOutside({} as MouseEvent);
        });
        expect(JSON.stringify(renderer.toJSON())).not.toContain('Voice send failed');
      }
      const click = renderer.root
        .findAllByType('button')
        .find(
          (button) => (failureDialog ? button.props.children : button.props['aria-label']) === label
        )!.props.onClick;
      await act(async () => {
        click();
        click();
        expect(store.get(captureDiscardsInFlightAtom)).toBe(1);
      });
      expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
      expect(deleteCapture).toHaveBeenCalledExactlyOnceWith('short-voice');
      expect(JSON.stringify(renderer.toJSON())).not.toMatch(
        /Discard voice recording\?|Voice send failed|Capsule/
      );
      expect(store.get(captureDiscardsInFlightAtom)).toBe(1);
      // A fresh send can fail with the same error while the old draft's delete keeps us mounted.
      await act(async () =>
        store.set(pendingVoiceSendDraftAtom, { ...draft, recordingId: 'next-voice' })
      );
      expect(JSON.stringify(renderer.toJSON())).toContain('Voice send failed');
      await act(async () => finishDelete());
      expect(store.get(captureDiscardsInFlightAtom)).toBe(0);
      renderer.unmount();
    }
  );

  it('defers (hides) the failure overlay on backdrop click without discarding the draft', async () => {
    // rev-H Issue 6 (R3) + R4 MAJOR: the defer signal must come from the
    // per-event clickOutsideDeactivates predicate, not from the trap's
    // onDeactivate (which fires on every teardown including Retry/Discard).
    setupSupportedRecorder();
    const onSendRecording = vi.fn().mockRejectedValueOnce(new Error('upload failed'));
    const recorderRef = createRef<VoiceRecorderComposerHandle>();
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = create(
        renderInProvider(
          React.createElement(VoiceRecorderComposer, {
            ref: recorderRef,
            onRetryRequest: vi.fn(),
            onSendRecording,
            getSendContext: createTestSendContext,
            ownsPendingVoiceDraft: true,
          })
        )
      );
    });

    await startRecording();
    await act(async () => {
      await recorderRef.current?.send();
    });

    // Failure overlay is open and FocusTrap captured its predicate.
    expect(JSON.stringify(renderer.toJSON())).toContain('Voice send failed');
    const clickOutside = focusTrapState.latest?.clickOutsideDeactivates;
    expect(clickOutside).toBeTypeOf('function');

    // Simulate user clicking the backdrop.
    let returned: boolean | undefined;
    await act(async () => {
      if (typeof clickOutside === 'function') {
        returned = clickOutside({} as MouseEvent);
      }
    });
    expect(returned).toBe(true);

    const afterDefer = JSON.stringify(renderer.toJSON());
    // Overlay hidden but capsule still visible — draft is preserved.
    expect(afterDefer).not.toContain('Voice send failed');
    expect(afterDefer).toContain('Capsule');
    expect(store.get(pendingVoiceSendDraftAtom)).toBeDefined();

    renderer.unmount();
  });

  it('does NOT mark the error as deferred when FocusTrap unmounts for Discard / Retry transitions', async () => {
    // R4 EXTREME-CONVERGENCE MAJOR (8/8 reviewers): focus-trap-react snapshots
    // onDeactivate at first mount and invokes it on every teardown, including
    // the unmount that happens when Retry/Discard flips showPendingSendError
    // to false. The previous wiring used onDeactivate as the defer signal,
    // so the closure with stale `discardConfirmationOpen=false` would defer
    // the message. After Cancel, the overlay would never re-appear.
    //
    // The new wiring drops onDeactivate entirely. This test simulates the
    // exact bug scenario: Discard click → trap unmounts → fires (snapshot)
    // onDeactivate → Cancel from confirmation → overlay must re-show.
    setupSupportedRecorder();
    const onSendRecording = vi.fn().mockRejectedValueOnce(new Error('upload failed'));
    const recorderRef = createRef<VoiceRecorderComposerHandle>();
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = create(
        renderInProvider(
          React.createElement(VoiceRecorderComposer, {
            ref: recorderRef,
            onRetryRequest: vi.fn(),
            onSendRecording,
            getSendContext: createTestSendContext,
            ownsPendingVoiceDraft: true,
          })
        )
      );
    });

    await startRecording(10_000);
    await act(async () => {
      await recorderRef.current?.send();
    });
    expect(JSON.stringify(renderer.toJSON())).toContain('Voice send failed');

    // Click Discard inside the failure overlay → opens confirmation; trap
    // unmounts and the mock fires the (snapshot) onDeactivate just like the
    // real library does. Under the BUG, this would call the defer code and
    // record errorMessage as deferred.
    const discardInOverlay = renderer.root
      .findAllByType('button')
      .find((b) => b.props.children === 'Discard');
    await act(async () => {
      discardInOverlay?.props.onClick();
    });
    expect(JSON.stringify(renderer.toJSON())).toContain('Discard voice recording?');

    // Cancel the discard confirmation. The retry overlay must re-appear.
    const cancelButton = renderer.root
      .findAllByType('button')
      .find((b) => b.props.children === 'Cancel');
    await act(async () => {
      cancelButton?.props.onClick();
    });
    expect(JSON.stringify(renderer.toJSON())).toContain('Voice send failed');

    renderer.unmount();
  });

  it('re-shows the failure overlay when an explicit Retry fails again with the same message', async () => {
    // R4 MAJOR (rev-B Issue 1, rev-G Issue 1): if the user has previously
    // deferred and then explicitly Retries from the capsule, a same-message
    // failure must re-surface the overlay rather than getting silently hidden
    // by stale defer state. beginRetry() clears deferredErrorMessage before
    // calling retry().
    setupSupportedRecorder();
    const message = 'upload failed';
    const onSendRecording = vi
      .fn()
      .mockRejectedValueOnce(new Error(message))
      .mockRejectedValueOnce(new Error(message));
    const recorderRef = createRef<VoiceRecorderComposerHandle>();
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = create(
        renderInProvider(
          React.createElement(VoiceRecorderComposer, {
            ref: recorderRef,
            onRetryRequest: vi.fn(),
            onSendRecording,
            getSendContext: createTestSendContext,
            ownsPendingVoiceDraft: true,
          })
        )
      );
    });

    await startRecording();
    await act(async () => {
      await recorderRef.current?.send();
    });
    expect(JSON.stringify(renderer.toJSON())).toContain('Voice send failed');

    // User defers via backdrop click predicate.
    const clickOutside = focusTrapState.latest?.clickOutsideDeactivates;
    await act(async () => {
      if (typeof clickOutside === 'function') {
        clickOutside({} as MouseEvent);
      }
    });
    expect(JSON.stringify(renderer.toJSON())).not.toContain('Voice send failed');

    // User clicks primary composer Send again.
    await act(async () => {
      await recorderRef.current?.send();
    });

    // Same-message failure must re-surface the overlay.
    expect(JSON.stringify(renderer.toJSON())).toContain('Voice send failed');
    expect(onSendRecording).toHaveBeenCalledTimes(2);

    renderer.unmount();
  });

  it('renders the capsule inside the shared Container without Line or inline padding', async () => {
    setupSupportedRecorder();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        renderInProvider(
          React.createElement(VoiceRecorderComposer, {
            ownsPendingVoiceDraft: false,
            onRetryRequest: vi.fn(),
            onSendRecording: vi.fn(),
            getSendContext: createTestSendContext,
          })
        )
      );
    });
    await startRecording();

    const containers = renderer.root.findAllByProps({ className: 'Container' });
    expect(containers).toHaveLength(1);
    expect(
      containers[0]!.findAll(
        (node) => node.type === 'div' && node.props.className === 'CapsuleStacked'
      )
    ).toHaveLength(1);
    expect(renderer.root.findAllByType('hr')).toHaveLength(0);
    expect(
      containers[0]!.findAll(
        (node) =>
          node.type === 'div' &&
          Boolean((node.props as { style?: { padding?: unknown } }).style?.padding)
      )
    ).toHaveLength(0);

    renderer.unmount();
  });
});
