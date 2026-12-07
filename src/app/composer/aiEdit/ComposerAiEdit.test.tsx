// @vitest-environment jsdom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { createEditor, Transforms, type Descendant } from 'slate';
import { withHistory } from 'slate-history';
import { Editable, ReactEditor, Slate, withReact } from 'slate-react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { usesCommandKey } from '../../shortcuts/shortcuts';
import { toPlainText } from '../../editor/output';
import { BlockType } from '../../editor/types';
import { beginLiveCapture, instructionMicAtom, parkLiveCapture } from '../capture/liveCapture';
import type {
  DictationCaptureFactory,
  DictationCaptureHandle,
} from '../dictation/dictationAudioCapture';
import type { DictationTranscriber } from '../dictation/dictationSession';
import { DICTATION_SAMPLE_RATE } from '../dictation/dictationSegmenter';
import { AiEditSelectionPill, AiEditSparkle, ComposerAiEdit } from './ComposerAiEdit';
import { useComposerAiEdit } from './useComposerAiEdit';
import { STATUS_TTL, TRANSIENT_STATUS_TTL } from './api';

const { send, capture, mockSessions } = vi.hoisted(() => {
  const send = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
  return {
    send,
    capture: vi.fn<DictationCaptureFactory>(),
    mockSessions: new Map<string, { send: typeof send }>(),
  };
});
let fallback = false;
let noRoomRoute: 'unavailable' | 'untrusted' | undefined;
vi.mock('../../computer/useRoomMindroomServer', () => ({
  useRoomMindroomServer: () => ({
    apiUrl: fallback || noRoomRoute ? undefined : 'https://writer.example.org',
    hasAgent: !fallback,
    unavailable: noRoomRoute === 'unavailable',
    pending: false,
  }),
}));
vi.mock('../../computer/useComputerApiUrl', () => ({
  useComputerApiUrls: () => ({ urls: ['https://instance.example.org'] }),
}));
vi.mock('../../computer/clientSessions', async (actual) => {
  const mx = await actual<typeof import('../../computer/clientSessions')>();
  return {
    ...mx,
    clientSessions: (_mx: unknown, url: string) => {
      const sessions = mockSessions.get(url) ?? { send };
      mockSessions.set(url, sessions);
      return sessions;
    },
  };
});
vi.mock('../dictation/dictationAudioCapture', () => ({
  createDefaultDictationCaptureFactory: () => capture,
}));
vi.mock('../../ui/IconTooltip', () => ({
  IconTooltip: ({ children }: { children: (ref: () => void) => React.ReactNode }) =>
    children(() => undefined),
}));

// Slate checks the property before dispatching shortcuts; jsdom only implements the attribute.
Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
  configurable: true,
  get(this: HTMLElement) {
    return this.closest('[contenteditable]')?.getAttribute('contenteditable') === 'true';
  },
});

const enabled = {
  enabled: true,
  model: 'writer',
  max_text_chars: 8000,
  max_instruction_chars: 500,
};
const answer = (text: string) => Response.json({ text, model: 'writer' });
const stableClient = {};
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => stableClient }));
let host: HTMLDivElement;
let root: Root;
let nextRoom = 0;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  send.mockReset();
  mockSessions.clear();
  capture.mockReset();
  fallback = false;
  noRoomRoute = undefined;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function mount({
  text = 'A rough sentence.',
  status = Response.json(enabled),
  voice,
  phone = true,
  statusProbe,
  initialDraft,
  ownerKey,
  recipientId,
}: {
  text?: string;
  status?: Response;
  voice?: DictationTranscriber;
  phone?: boolean;
  statusProbe?: () => Response;
  initialDraft?: Descendant[];
  ownerKey?: string;
  recipientId?: string;
} = {}) {
  const roomId = `!room${++nextRoom}:example.org`;
  send.mockImplementation(async (path) => {
    if (path.includes('/status')) return statusProbe?.() ?? status.clone();
    throw new Error('Unexpected rewrite');
  });
  const store = createStore();
  const editor = withHistory(withReact(createEditor()));
  const draft: Descendant[] = initialDraft ?? [{ type: BlockType.Paragraph, children: [{ text }] }];
  const sent = vi.fn<(body: string) => void>();
  function Harness({
    id,
    autocomplete,
    recipient,
    phoneLayout,
  }: {
    id: string;
    autocomplete: boolean;
    recipient?: string;
    phoneLayout: boolean;
  }) {
    const container = useRef<HTMLDivElement>(null);
    const ai = useComposerAiEdit({
      editor,
      roomId: id,
      ownerKey: ownerKey ?? id,
      recipientId: recipient,
      hidden: false,
      autocomplete,
      transcriber: voice ? () => voice : undefined,
    });
    return (
      <div ref={container}>
        {!phoneLayout && !ai.panel && ai.selection && (
          <AiEditSelectionPill ai={ai} editor={editor} root={container} range={ai.selection} />
        )}
        <div>
          <Slate editor={editor} initialValue={draft} onChange={ai.onChange}>
            <ComposerAiEdit ai={ai} phone={phoneLayout} />
            <div data-composer-editor-scrollport>
              <Editable onKeyDown={ai.onKeyDown} scrollSelectionIntoView={() => undefined} />
            </div>
          </Slate>
        </div>
        <AiEditSparkle ai={ai} />
        <button
          type="button"
          onClick={() => {
            ai.clear();
            sent(toPlainText(editor.children));
          }}
        >
          Send
        </button>
      </div>
    );
  }
  const render = (
    id = roomId,
    autocomplete = false,
    recipient = recipientId,
    phoneLayout = phone
  ) =>
    act(async () =>
      root.render(
        <Provider store={store}>
          <Harness
            id={id}
            autocomplete={autocomplete}
            recipient={recipient}
            phoneLayout={phoneLayout}
          />
        </Provider>
      )
    );
  await render();
  const select = (start: number, end: number) =>
    act(async () =>
      Transforms.select(editor, {
        anchor: { path: [0, 0], offset: start },
        focus: { path: [0, 0], offset: end },
      })
    );
  const content = () => toPlainText(editor.children);
  const editable = host.querySelector<HTMLElement>('[contenteditable]')!;
  return { editor, content, select, editable, render, store, sent };
}
const find = (name: string) =>
  [...host.querySelectorAll('button')].find(
    (item) => (item.getAttribute('aria-label') ?? item.textContent?.trim()) === name
  );
const click = (name: string) => act(async () => find(name)!.click());
const key = (target: Element, name: string, options: KeyboardEventInit = {}) =>
  act(async () => {
    return target.dispatchEvent(
      new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...options })
    );
  });
const body = (nth = 0): unknown => {
  const call = send.mock.calls.filter(([path]) => path.endsWith('/rewrite'))[nth];
  return JSON.parse(String(call?.[1]?.body));
};

it('fixes a docked selection, diffs it, retries the original, and undoes losslessly', async () => {
  const { content, select, editable } = await mount();
  expect(find('Fix')).toBeUndefined();
  await select(2, 7);
  const pill = host.querySelector('[aria-label="Selection"]');
  expect(pill?.nextElementSibling).toBe(editable.parentElement);
  expect(
    find('Fix')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
  ).toBe(false);
  send.mockResolvedValueOnce(answer('clean')).mockResolvedValueOnce(answer('clear'));
  await click('Fix');
  expect(body()).toMatchObject({
    mode: 'fix',
    target_text: 'rough',
    context_before: 'A ',
    context_after: ' sentence.',
  });
  expect(content()).toBe('A clean sentence.');
  expect(host.textContent).toContain('Fix applied to selection');
  await click('Diff');
  expect(host.querySelector('del')?.textContent).toBe('rough');
  expect(host.querySelector('ins')?.textContent).toBe('clean');
  await click('Diff');
  expect(host.querySelector('del')).toBeNull();
  await click('Retry');
  expect(body(1)).toEqual(body(0));
  expect(content()).toBe('A clear sentence.');
  await click('Undo');
  expect(content()).toBe('A rough sentence.');
  expect(host.textContent).not.toContain('applied to selection');
});

it('preserves a hanging paragraph break in Diff, Retry, Undo and Redo', async () => {
  const { editor, content } = await mount({
    initialDraft: ['alpha', 'beta'].map((text) => ({
      type: BlockType.Paragraph,
      children: [{ text }],
    })),
  });
  await act(async () =>
    Transforms.select(editor, {
      anchor: { path: [0, 0], offset: 0 },
      focus: { path: [1, 0], offset: 0 },
    })
  );
  send.mockResolvedValueOnce(answer('ALPHA')).mockResolvedValueOnce(answer('Alpha'));
  await click('Fix');
  expect(body()).toMatchObject({ target_text: 'alpha\n' });
  expect(content()).toBe('ALPHA\nbeta');
  await click('Diff');
  const deleted = host.querySelector('del');
  expect(deleted?.textContent).toBe('alpha');
  expect(deleted?.parentElement?.textContent).toBe('alphaALPHA\n');
  await click('Retry');
  expect(body(1)).toEqual(body());
  expect(content()).toBe('Alpha\nbeta');
  expect(editor.history.undos).toHaveLength(1);
  await click('Undo');
  expect(content()).toBe('alpha\nbeta');
  await act(async () => editor.redo());
  expect(content()).toBe('Alpha\nbeta');
});

it('routes Mod+Z from the focused Diff button to Slate instead of the global shortcut', async () => {
  const { content, select } = await mount();
  await select(2, 7);
  send.mockResolvedValueOnce(answer('clean'));
  await click('Fix');
  const diff = find('Diff')!;
  await act(async () => diff.focus());
  await click('Diff');
  expect(document.activeElement).toBe(diff);
  expect(host.querySelector('ins')?.textContent).toBe('clean');
  const globalUndo = vi.fn();
  window.addEventListener('keydown', globalUndo);
  try {
    await key(diff, 'z', { code: 'KeyZ', [usesCommandKey() ? 'metaKey' : 'ctrlKey']: true });
    expect(content()).toBe('A rough sentence.');
    expect(find('Diff')).toBeUndefined();
    expect(globalUndo).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('keydown', globalUndo);
  }
});

it.each([false, true])(
  'undoes a selection rewrite with a trailing newline (retry: %s)',
  async (retry) => {
    const { content, editor, select } = await mount();
    await select(2, 7);
    send.mockResolvedValueOnce(answer('clean\n')).mockResolvedValueOnce(answer('clear'));
    await click('Fix');
    expect(content()).toBe('A clean\n sentence.');
    if (retry) {
      await click('Retry');
      expect(body(1)).toEqual(body(0));
      expect(content()).toBe('A clear sentence.');
    }
    expect(editor.history.undos).toHaveLength(1);
    await click('Undo');
    expect(content()).toBe('A rough sentence.');
    expect(find('Undo')).toBeUndefined();
  }
);

it('retries a leading newline beside bold text from the original selection, with one Undo and Redo', async () => {
  const heading = { text: 'Title: ', bold: true };
  const original = [
    { type: BlockType.Paragraph, children: [heading, { text: 'rough sentence.' }] },
  ];
  const { editor, content } = await mount({ initialDraft: original });
  await act(async () =>
    Transforms.select(editor, {
      anchor: { path: [0, 1], offset: 0 },
      focus: { path: [0, 1], offset: 5 },
    })
  );
  send.mockResolvedValueOnce(answer('\nclean')).mockResolvedValueOnce(answer('polished'));
  await click('Fix');
  expect(content()).toBe('Title: \nclean sentence.');
  await click('Retry');
  expect(body(1)).toEqual(body(0));
  const polished = [
    { type: BlockType.Paragraph, children: [heading, { text: 'polished sentence.' }] },
  ];
  expect(editor.children).toEqual(polished);
  expect(editor.history.undos).toHaveLength(1);
  await click('Undo');
  expect(editor.children).toEqual(original);
  expect(editor.history.undos).toHaveLength(0);
  await act(async () => editor.redo());
  expect(editor.children).toEqual(polished);
});

it('floats above a selection in a 60px editor, falls below near the viewport top, and hides when scrolled out', async () => {
  const { select, editable, render } = await mount({ phone: false });
  const editorFrame = editable.parentElement!.parentElement!;
  const container = vi
    .spyOn(editorFrame.parentElement!, 'getBoundingClientRect')
    .mockReturnValue(new DOMRect(100, 100, 240, 64));
  const port = vi
    .spyOn(editable.parentElement!, 'getBoundingClientRect')
    .mockReturnValue(new DOMRect(120, 102, 210, 60));
  const rangeRect = vi.fn(() => new DOMRect(310, 106, 30, 18));
  const toDOMRange = ReactEditor.toDOMRange;
  vi.spyOn(ReactEditor, 'toDOMRange').mockImplementation((editor, range) => {
    const domRange = toDOMRange(editor, range);
    domRange.getBoundingClientRect = rangeRect;
    return domRange;
  });
  await select(2, 7);
  const pill = host.querySelector<HTMLElement>('[aria-label="Selection"]')!;
  expect(pill.parentElement).toBe(editorFrame.parentElement);
  Object.defineProperties(pill, { offsetWidth: { value: 100 }, offsetHeight: { value: 40 } });
  window.dispatchEvent(new Event('scroll'));
  expect(pill.style.visibility).toBe('visible');
  expect(pill.style.transform).toBe('translate(140px, -42px)'); // 8px above the selection's 106px top.

  rangeRect.mockReturnValue(new DOMRect(310, 80, 30, 18));
  window.dispatchEvent(new Event('scroll'));
  expect(pill.style.visibility).toBe('hidden');

  container.mockReturnValue(new DOMRect(100, 0, 240, 64));
  port.mockReturnValue(new DOMRect(120, 2, 210, 60));
  rangeRect.mockReturnValue(new DOMRect(120, 7, 30, 18));
  window.dispatchEvent(new Event('scroll'));
  expect(pill.style.visibility).toBe('visible');
  expect(pill.style.transform).toBe('translate(0px, 33px)'); // 8px below the selection's 25px bottom.
  expect(pill.style.maxInlineSize).not.toBe('');
  await render(undefined, false, undefined, true);
  const docked = host.querySelector<HTMLElement>('[aria-label="Selection"]')!;
  expect(pill.isConnected).toBe(false);
  expect(docked.parentElement).toBe(editorFrame);
  window.dispatchEvent(new Event('scroll'));
  expect(docked.style.transform).toBe('');
  expect(docked.style.visibility).toBe('');
  expect(docked.style.maxInlineSize).toBe('');
});

it('opens the whole-draft prompt with Sparkle or Mod+Shift+E and leaves Mod+K to the palette', async () => {
  const { editor, content, editable } = await mount();
  await click('AI edit');
  expect(host.textContent).toContain('Whole draft');
  const prompt = host.querySelector<HTMLInputElement>('input')!;
  expect(document.activeElement).toBe(prompt);
  await key(prompt, 'Escape');
  expect(document.activeElement).toBe(editable);
  const apple = usesCommandKey();
  const mod = { [apple ? 'metaKey' : 'ctrlKey']: true };
  expect(find('AI edit')?.getAttribute('aria-keyshortcuts')).toBe(
    `${apple ? 'Meta' : 'Control'}+Shift+E`
  );
  const windowKey = vi.fn<(event: KeyboardEvent) => void>();
  window.addEventListener('keydown', windowKey);
  try {
    await key(editable, 'k', { code: 'KeyK', keyCode: 75, ...mod });
    expect(windowKey.mock.calls[0]?.[0]).toMatchObject({ key: 'k', defaultPrevented: false });
    expect(host.querySelector('input')).toBeNull();
    windowKey.mockClear();
    await key(editable, 'E', { code: 'KeyE', keyCode: 69, shiftKey: true, ...mod });
    expect(windowKey).not.toHaveBeenCalled();
    expect(host.querySelector('input')).not.toBeNull();
  } finally {
    window.removeEventListener('keydown', windowKey);
  }
  send.mockResolvedValueOnce(answer('A sentence.'));
  await click('Shorter');
  expect(body()).toMatchObject({
    mode: 'prompt',
    target_text: 'A rough sentence.',
    instruction: 'Make this shorter and more concise while keeping the key meaning.',
  });
  expect(host.textContent).toContain('Shorter applied to draft');
  await click('Keep');
  expect(content()).toBe('A sentence.');
  expect(find('Keep')).toBeUndefined();
  await act(async () => editor.undo());
  expect(content()).toBe('A rough sentence.');
});

it('keeps the original range through prompt focus and dismisses review on a manual edit or Send', async () => {
  const { editor, content, select, sent, render } = await mount();
  await select(2, 7);
  await render(undefined, true);
  expect(find('Prompt…')).toBeUndefined();
  await render();
  await click('Prompt…');
  const prompt = host.querySelector<HTMLInputElement>('input')!;
  expect(host.textContent).toContain('Selection');
  await select(0, 0); // Slate's current selection need not match the range the prompt captured.
  prompt.value = 'Be precise';
  send.mockResolvedValueOnce(answer('concise')).mockResolvedValueOnce(answer('Ready to send.'));
  await key(prompt, 'Enter');
  expect(body()).toMatchObject({ mode: 'prompt', instruction: 'Be precise', target_text: 'rough' });
  expect(content()).toBe('A concise sentence.');
  await act(async () => editor.insertText('!'));
  expect(find('Keep')).toBeUndefined();
  await click('AI edit');
  await key(host.querySelector('input')!, 'Enter');
  expect(body(1)).toMatchObject({ mode: 'fix' });
  await click('Send');
  expect(sent).toHaveBeenCalledWith('Ready to send.');
  expect(find('Keep')).toBeUndefined();
});

it('reserves the microphone, retries empty speech, and sends the spoken text as an instruction', async () => {
  const flush = vi.fn(async () => undefined);
  const dispose = vi.fn();
  capture.mockImplementation(async ({ onFrame }) => {
    onFrame(Float32Array.of(0.1, -0.1));
    return { stopAndFlush: flush, dispose };
  });
  const transcribe = vi
    .fn<DictationTranscriber['transcribe']>()
    .mockResolvedValueOnce({ text: '  ', seconds: 0 })
    .mockResolvedValueOnce({ text: ' Make it formal. ', seconds: 1 });
  const { store, content, select } = await mount({ voice: { transcribe } });
  await select(2, 7);
  send.mockResolvedValueOnce(answer('unpolished'));
  await click('Voice edit');
  expect(host.textContent).toContain('Listening for edit instruction…');
  expect(store.get(instructionMicAtom)).toBeDefined();
  await expect(
    beginLiveCapture(store, 'voice', () => {
      throw new Error('mic should already be held');
    })
  ).resolves.toBe(false);
  await click('Apply');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('No edit instruction');
  expect(content()).toBe('A rough sentence.');
  expect(store.get(instructionMicAtom)).toBeUndefined();
  await click('Retry');
  await click('Apply');
  expect(flush).toHaveBeenCalledTimes(2);
  expect(dispose).toHaveBeenCalledTimes(2);
  expect(transcribe.mock.calls[1]?.[0]).toMatchObject({ type: 'audio/wav', size: 48 });
  expect(body()).toMatchObject({
    mode: 'prompt',
    instruction: 'Make it formal.',
    target_text: 'rough',
  });
  expect(content()).toBe('A unpolished sentence.');
  expect(host.textContent).toContain('Voice edit applied to selection');
});

it('keeps Escape in the bar after Apply moves focus from Apply to Cancel', async () => {
  capture.mockImplementation(async ({ onFrame }) => {
    onFrame(new Float32Array([0.1]));
    return { dispose: vi.fn(), stopAndFlush: async () => undefined };
  });
  const transcribe = vi
    .fn<DictationTranscriber['transcribe']>()
    .mockImplementation(() => new Promise(() => undefined));
  const { select, editable } = await mount({ voice: { transcribe } });
  await select(2, 7);
  await click('Voice edit');
  expect(document.activeElement).toBe(find('Apply'));
  await click('Apply');
  expect(host.textContent).toContain('Transcribing');
  const cancel = find('Cancel')!;
  expect(document.activeElement).toBe(cancel);
  const signal = transcribe.mock.calls[0]?.[2];
  expect(signal?.aborted).toBe(false);
  await key(cancel, 'Escape');
  expect(signal?.aborted).toBe(true);
  expect(find('Cancel')).toBeUndefined();
  expect(document.activeElement).toBe(editable);
});

it('stops at the 25-second cap and automatically sends the captured voice instruction', async () => {
  const dispose = vi.fn();
  const stopAndFlush = vi.fn(async () => undefined);
  capture.mockResolvedValue({ dispose, stopAndFlush });
  const transcribe = vi
    .fn<DictationTranscriber['transcribe']>()
    .mockResolvedValue({ text: 'Make it formal.', seconds: 25 });
  const { store, select, content } = await mount({ voice: { transcribe } });
  send.mockResolvedValueOnce(answer('unpolished'));
  await select(2, 7);
  await click('Voice edit');
  const { onFrame } = capture.mock.calls[0]![0];
  await act(async () => onFrame(new Float32Array(24 * DICTATION_SAMPLE_RATE).fill(0.1)));
  expect(transcribe).not.toHaveBeenCalled();
  await act(async () => onFrame(new Float32Array(2 * DICTATION_SAMPLE_RATE).fill(0.1)));
  expect(stopAndFlush).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledOnce();
  expect(store.get(instructionMicAtom)).toBeUndefined();
  expect(transcribe.mock.calls[0]?.[0].size).toBe(44 + 25 * DICTATION_SAMPLE_RATE * 2);
  expect(body()).toMatchObject({ instruction: 'Make it formal.', target_text: 'rough' });
  expect(content()).toBe('A unpolished sentence.');
});

it('recovers failed rewrites and aborts late results when the composer switches rooms', async () => {
  const { render, content } = await mount();
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => {
    resolve = done;
  });
  send.mockResolvedValueOnce(new Response(null, { status: 500 })).mockReturnValueOnce(pending);
  await click('AI edit');
  await click('Run');
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(content()).toBe('A rough sentence.');
  await click('Retry');
  const signal = send.mock.calls.at(-1)?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  await render('!different:example.org');
  expect(signal?.aborted).toBe(true);
  await act(async () => resolve(answer('Never apply this')));
  expect(content()).toBe('A rough sentence.');
  expect(find('Retry')).toBeUndefined();
});

it.each([
  { text: 'A draft', status: new Response(null, { status: 404 }) },
  { text: 'A draft', status: Response.json({ ...enabled, enabled: false }) },
  { text: '  ', status: Response.json(enabled) },
])('shows no AI controls when unavailable or the draft is blank', async (options) => {
  const errors = vi.spyOn(console, 'error');
  const { select, editable, editor } = await mount(options);
  await select(0, 2);
  await act(async () => ReactEditor.focus(editor));
  await key(editable, 'E', {
    code: 'KeyE',
    keyCode: 69,
    shiftKey: true,
    [usesCommandKey() ? 'metaKey' : 'ctrlKey']: true,
  });
  expect(find('AI edit')).toBeUndefined();
  expect(find('Fix')).toBeUndefined();
  expect(host.querySelector('input')).toBeNull();
  expect(errors).not.toHaveBeenCalled();
});

it('backs off after transient startup failures in the same mounted room', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const statusProbe = vi
    .fn()
    .mockReturnValueOnce(new Response(null, { status: 503 }))
    .mockReturnValueOnce(new Response(null, { status: 503 }))
    .mockImplementation(() => Response.json(enabled));
  const { content } = await mount({ statusProbe });
  expect(find('AI edit')).toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(TRANSIENT_STATUS_TTL));
  expect(statusProbe).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(2 * TRANSIENT_STATUS_TTL - 1));
  expect(statusProbe).toHaveBeenCalledTimes(2);
  expect(find('AI edit')).toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(statusProbe).toHaveBeenCalledTimes(3);
  expect(find('AI edit')).toBeDefined();
  expect(content()).toBe('A rough sentence.');
});

it.each(['unavailable', 'untrusted'] as const)(
  'does not fall back when the agent room route is %s',
  async (route) => {
    noRoomRoute = route;
    await mount();
    expect(send).not.toHaveBeenCalled();
    expect(mockSessions.has('https://instance.example.org')).toBe(false);
    expect(find('AI edit')).toBeUndefined();
  }
);

it.each([true, false])('does not poll a settled status (enabled: %s)', async (initiallyEnabled) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const statusProbe = vi
    .fn()
    .mockImplementationOnce(() => Response.json({ ...enabled, enabled: initiallyEnabled }))
    .mockImplementation(() => Response.json({ ...enabled, enabled: !initiallyEnabled }));
  const { render } = await mount({ statusProbe });
  expect(Boolean(find('AI edit'))).toBe(initiallyEnabled);
  await act(async () => vi.advanceTimersByTimeAsync(STATUS_TTL));
  expect(statusProbe).toHaveBeenCalledTimes(1);
  expect(Boolean(find('AI edit'))).toBe(initiallyEnabled);
  await render('!another:example.org');
  expect(statusProbe).toHaveBeenCalledTimes(2);
  expect(Boolean(find('AI edit'))).toBe(!initiallyEnabled);
});

it('hides stale availability while a failed status revalidation retries, but preserves the error', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const statusProbe = vi
    .fn()
    .mockImplementationOnce(() => Response.json(enabled))
    .mockImplementationOnce(() => new Response(null, { status: 503 }))
    .mockImplementation(() => Response.json(enabled));
  await mount({ statusProbe });
  send.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await click('AI edit');
  await click('Run');
  expect(statusProbe).toHaveBeenCalledTimes(2);
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(find('AI edit')).toBeUndefined();
  expect(find('Retry')).toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(TRANSIENT_STATUS_TTL));
  expect(statusProbe).toHaveBeenCalledTimes(3);
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(find('Retry')).toBeDefined();
});

it.each([
  [503, true],
  [503, false],
  [403, false],
  [404, true],
] as const)(
  'a rewrite %i keeps feedback visible after revalidation (enabled: %s)',
  async (status, stillEnabled) => {
    const statusProbe = vi
      .fn()
      .mockImplementationOnce(() => Response.json(enabled))
      .mockImplementation(() => Response.json({ ...enabled, enabled: stillEnabled }));
    const { content, editor } = await mount({ statusProbe });
    send.mockResolvedValueOnce(new Response(null, { status }));
    await click('AI edit');
    await click('Run');
    expect(statusProbe).toHaveBeenCalledTimes(2);
    expect(content()).toBe('A rough sentence.');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      'AI couldn’t edit the text'
    );
    if (!stillEnabled) {
      expect(find('AI edit')).toBeUndefined();
      expect(find('Retry')).toBeUndefined();
      expect(find('Dismiss')).toBeDefined();
      await act(async () => editor.insertText('!'));
      expect(host.querySelector('[role="alert"]')).toBeNull();
      return;
    }
    expect(find('Retry')).toBeDefined();
    send.mockResolvedValueOnce(answer('A cleaner sentence.'));
    await click('Retry');
    expect(body(1)).toEqual(body(0));
    expect(content()).toBe('A cleaner sentence.');
  }
);

it('a fallback rewrite 404 rechecks unscoped status and leaves a dismissible error', async () => {
  fallback = true;
  const statusProbe = vi
    .fn()
    .mockImplementationOnce(() => Response.json(enabled))
    .mockImplementationOnce(() => new Response(null, { status: 404 }));
  const { content } = await mount({ statusProbe });
  expect(send.mock.calls[0]?.[0]).toBe('/api/composer/v1/status');
  send.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await click('AI edit');
  await click('Run');
  expect(body()).not.toHaveProperty('room_id');
  expect(statusProbe).toHaveBeenCalledTimes(2);
  expect(send.mock.calls.at(-1)?.[0]).toBe('/api/composer/v1/status');
  expect(find('AI edit')).toBeUndefined();
  expect(find('Retry')).toBeUndefined();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('AI couldn’t edit the text');
  await click('Dismiss');
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(content()).toBe('A rough sentence.');
});

it.each([
  {
    destination: 'All Threads room',
    useFallback: true,
    ownerKey: 'all-threads-draft',
    nextRoomId: '!another-destination:example.org',
  },
  {
    destination: 'Home recipient',
    useFallback: false,
    ownerKey: 'home-shared-draft',
    recipientId: '@old:example.org',
    nextRecipientId: '@new:example.org',
  },
])(
  'aborts a rewrite when the $destination changes without changing the draft or server',
  async ({ useFallback, ownerKey, recipientId, nextRoomId, nextRecipientId }) => {
    fallback = useFallback;
    const statusProbe = vi.fn(() => Response.json(enabled));
    const { render, content } = await mount({ ownerKey, recipientId, statusProbe });
    let resolve!: (response: Response) => void;
    send.mockReturnValueOnce(
      new Promise<Response>((done) => {
        resolve = done;
      })
    );
    await click('AI edit');
    await click('Run');
    expect(find('Cancel')).toBeDefined();
    const signal = send.mock.calls.at(-1)?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    await render(nextRoomId, false, nextRecipientId);
    expect(statusProbe).toHaveBeenCalledTimes(1);
    expect(signal?.aborted).toBe(true);
    expect(find('Cancel')).toBeUndefined();
    await act(async () => resolve(answer('Never apply this')));
    expect(content()).toBe('A rough sentence.');
  }
);

it('keeps an over-limit prompt mounted and focused so it can be shortened and run', async () => {
  const { content } = await mount({
    status: Response.json({ ...enabled, max_instruction_chars: 10 }),
  });
  await click('AI edit');
  const input = host.querySelector<HTMLInputElement>('input')!;
  input.value = 'Please make it more formal';
  await key(input, 'Enter');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('instruction is too long');
  expect(host.querySelector('input')).toBe(input);
  expect(input.value).toBe('Please make it more formal');
  expect(document.activeElement).toBe(input);
  expect(send).toHaveBeenCalledTimes(1);
  input.value = 'Formal';
  send.mockResolvedValueOnce(answer('A sentence.'));
  await key(input, 'Enter');
  expect(body()).toMatchObject({ mode: 'prompt', instruction: 'Formal' });
  expect(content()).toBe('A sentence.');
});

it('does not send or strip a marked draft and keeps the prompt available', async () => {
  const initialDraft = [
    { type: BlockType.Paragraph, children: [{ text: 'Keep the emphasis', bold: true }] },
  ];
  const { editor } = await mount({ initialDraft });
  await click('AI edit');
  const input = host.querySelector<HTMLInputElement>('input')!;
  input.value = 'Make it shorter';
  await key(input, 'Enter');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    'Select a plain-text passage'
  );
  expect(host.querySelector('input')).toBe(input);
  expect(input.value).toBe('Make it shorter');
  expect(send).toHaveBeenCalledTimes(1);
  expect(editor.children).toEqual(initialDraft);
});

it.each(['Cancel via Enter', 'room switch', 'parking the window'])(
  'releases the mic before pending permission resolves on %s',
  async (reason) => {
    let resolve!: (handle: DictationCaptureHandle) => void;
    capture.mockReturnValue(
      new Promise<DictationCaptureHandle>((complete) => {
        resolve = complete;
      })
    );
    const transcribe = vi.fn<DictationTranscriber['transcribe']>();
    const { store, select, render } = await mount({ voice: { transcribe } });
    await select(2, 7);
    await click('Voice edit');
    expect(store.get(instructionMicAtom)).toBeDefined();
    if (reason === 'room switch') await render('!another:example.org');
    else if (reason === 'parking the window') await act(async () => parkLiveCapture(store));
    else {
      const cancel = find('Cancel')!;
      cancel.focus();
      expect(document.activeElement).toBe(cancel);
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      // jsdom doesn't synthesize a click for a button's default Enter activation.
      await act(async () => {
        if (cancel.dispatchEvent(enter)) cancel.click();
      });
      expect(enter.defaultPrevented).toBe(false);
      expect(find('Apply')).toBeUndefined();
    }
    expect(find('Apply')).toBeUndefined();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(store.get(instructionMicAtom)).toBeUndefined();
    const allowed = new Error('capture factory reached');
    for (const kind of ['dictation', 'voice'] as const) {
      // eslint-disable-next-line no-await-in-loop
      await expect(
        beginLiveCapture(store, kind, () => {
          throw allowed;
        })
      ).rejects.toThrow(allowed);
    }
    const late = { dispose: vi.fn(), stopAndFlush: vi.fn() };
    await act(async () => resolve(late));
    expect(late.dispose).toHaveBeenCalledExactlyOnceWith();
    expect(late.stopAndFlush).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
  }
);
