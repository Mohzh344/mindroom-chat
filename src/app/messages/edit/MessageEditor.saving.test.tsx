// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MatrixEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { useRef } from 'react';
import { Transforms, type Editor } from 'slate';
import { afterEach, expect, it, vi } from 'vitest';
import { runFindTarget } from '../../shortcuts/findTarget';
import { useTimelineFind } from '../../timeline/find/useTimelineFind';
import { MessageEditor } from './MessageEditor';

const state = vi.hoisted(() => ({
  content: {},
  markdown: false,
  editor: undefined as Editor | undefined,
  sendMessage:
    vi.fn<
      (room: string, thread: string | null, content: unknown) => Promise<{ event_id: string }>
    >(),
}));

vi.mock('../../editor/Editor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../editor/Editor')>();
  return {
    ...actual,
    useEditor: () => {
      const editor = actual.useEditor();
      state.editor = editor;
      return editor;
    },
  };
});
vi.mock('./useEditableContent', () => ({
  useEditableContent: () => ({ content: state.content, failed: false }),
}));
vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({ getUserId: () => '@me:example.org', sendMessage: state.sendMessage }),
  useOptionalMatrixClient: () => undefined,
}));
vi.mock('../../emoji/useImagePackRooms', () => ({ useImagePackRooms: () => [] }));
vi.mock('../../config/useClientConfig', () => ({ useOptionalClientConfig: () => undefined }));
vi.mock('../../preferences/useSettingValue', () => ({
  useSettingValue: (_atom: unknown, key: string) => key === 'isMarkdown' && state.markdown,
}));
vi.mock('../../editor/autocomplete/EmoticonAutocomplete', () => ({
  EmoticonAutocomplete: () => null,
}));

// jsdom does not implement isContentEditable, which slate-react checks in non-readOnly key handlers.
Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
  configurable: true,
  get(this: HTMLElement) {
    return this.closest('[contenteditable]')?.getAttribute('contenteditable') === 'true';
  },
});

afterEach(() => {
  cleanup();
  state.editor = undefined;
  state.markdown = false;
  state.sendMessage.mockReset();
});

const makeEvent = (body: string, formatted_body?: string) => {
  const original = {
    msgtype: 'm.text',
    body,
    ...(formatted_body ? { format: 'org.matrix.custom.html', formatted_body } : {}),
  };
  state.content = original;
  return new MatrixEvent({
    event_id: '$msg',
    room_id: '!room:example.org',
    type: 'm.room.message',
    sender: '@me:example.org',
    content: original,
  });
};

it('cancels the inline edit before pane-level Escape can close Find', () => {
  const onDone = vi.fn();
  const mEvent = makeEvent('Before edit');
  const mx = {} as MatrixClient;
  function Pane() {
    const scrollRef = useRef<HTMLDivElement>(null);
    const find = useTimelineFind({
      mx,
      scopeKey: 'thread',
      scrollRef,
      makeEntries: () => [],
      events: [mEvent],
      timelineSetFor: () => undefined,
      encrypted: false,
      scrollToEvent: () => false,
    });
    return (
      <div ref={find.containerRef}>
        <div ref={scrollRef}>
          <MessageEditor
            room={{ roomId: '!room:example.org' } as Room}
            mEvent={mEvent}
            onDone={onDone}
          />
        </div>
        {find.open && <input aria-label="Find" ref={find.bar.inputRef} />}
      </div>
    );
  }
  const { container } = render(<Pane />);
  act(() => {
    expect(runFindTarget('open')).toBe(true);
  });
  const editable = container.querySelector<HTMLElement>('[data-editable-name="MessageEditor"]')!;
  editable.focus();
  expect(fireEvent.keyDown(editable, { key: 'Escape', code: 'Escape', keyCode: 27 })).toBe(false);
  expect(onDone).toHaveBeenCalledOnce();
  expect(screen.getByRole('textbox', { name: 'Find' })).toBeDefined();
});

it('closes on Escape while editing, but ignores Escape while saving in readOnly mode', async () => {
  // Verify Escape works while editing (sanity check that key events reach handleKeyDown).
  const onCancelEditing = vi.fn();
  const first = render(
    <MessageEditor
      room={{ roomId: '!room:example.org' } as Room}
      mEvent={makeEvent('Before edit')}
      onDone={onCancelEditing}
    />
  );
  const firstEditable = first.container.querySelector<HTMLElement>(
    '[data-editable-name="MessageEditor"]'
  )!;
  fireEvent.keyDown(firstEditable, { key: 'Escape', code: 'Escape', keyCode: 27 });
  expect(onCancelEditing).toHaveBeenCalledTimes(1);
  cleanup();

  // Now start saving and verify Escape does not close the editor while readOnly={saving}.
  let resolveSend: ((value: { event_id: string }) => void) | undefined;
  state.sendMessage.mockImplementation(
    () =>
      new Promise<{ event_id: string }>((resolve) => {
        resolveSend = resolve;
      })
  );
  const onDone = vi.fn();
  const { container } = render(
    <MessageEditor
      room={{ roomId: '!room:example.org' } as Room}
      mEvent={makeEvent('Before edit')}
      onDone={onDone}
    />
  );
  await act(async () => {
    Transforms.insertText(state.editor!, ' updated');
  });
  await act(async () => {
    fireEvent.click(screen.getByText('Save'));
  });

  const editable = container.querySelector<HTMLElement>('[data-editable-name="MessageEditor"]')!;
  expect(editable.getAttribute('contenteditable')).toBe('false');
  fireEvent.keyDown(editable, { key: 'Escape', code: 'Escape', keyCode: 27 });
  expect(onDone).not.toHaveBeenCalled();

  await act(async () => {
    resolveSend?.({ event_id: '$edit' });
  });
  expect(onDone).toHaveBeenCalledTimes(1);
});

const adaLink = '<a href="https://matrix.to/#/@ada:example.org">Ada</a>';
const room = { roomId: '!room:example.org' } as Room;

it('closes an untouched Markdown edit without sending a replacement', () => {
  state.markdown = true;
  const mEvent = makeEvent('**Bold**', '<strong data-md="**">Bold</strong>');
  const onDone = vi.fn();
  render(<MessageEditor room={room} mEvent={mEvent} onDone={onDone} />);
  fireEvent.click(screen.getByText('Save'));
  expect(onDone).toHaveBeenCalledOnce();
  expect(state.sendMessage).not.toHaveBeenCalled();
});

it.each([
  {
    name: 'details',
    body: 'Ada\n\n<details><summary>Title</summary>\n\n**Body**\n</details>',
    html: `<p>${adaLink}</p>\n<details><summary>Title</summary>\n<p><strong>Body</strong></p>\n</details>`,
    keeps: ['<details><summary>Title</summary>', '<p><strong>Body</strong></p>', '</details>'],
  },
  {
    name: 'details followed by a bold paragraph',
    body: 'Ada\n\n<details><summary>Title</summary>\n\n**Body**\n\n</details>\n\n**After**',
    html:
      `<p>${adaLink}</p>\n<details><summary>Title</summary>\n<p><strong>Body</strong></p>\n` +
      '</details>\n<p><strong>After</strong></p>',
    keeps: [
      '<details><summary>Title</summary>',
      '<p><strong>Body</strong></p>',
      '</details>\n<p><strong>After</strong></p>',
    ],
    keepsBody: '</details>\n\n**After**',
  },
  {
    name: 'footnotes',
    body: 'Ada[^source]\n\n[^source]: **Source**\n\n    Second paragraph',
    html:
      `<p>${adaLink}<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup></p>\n` +
      '<hr class="footnotes-sep"><section class="footnotes"><ol class="footnotes-list">' +
      '<li id="fn1" class="footnote-item"><p><strong>Source</strong></p>\n' +
      '<p>Second paragraph <a href="#fnref1" class="footnote-backref">↩</a></p></li></ol></section>',
    keeps: [
      'href="#fn1"',
      '<section class="footnotes">',
      '<p><strong>Source</strong></p>',
      '<p>Second paragraph ',
    ],
  },
  {
    name: 'code containing a backtick and a following paragraph',
    body: 'Ada ``foo`bar``\n\nAnother paragraph',
    html: `<p>${adaLink} <code>foo\`bar</code></p>\n<p>Another paragraph</p>`,
    keeps: ['<code>foo`bar</code></p>', '<p>Another paragraph</p>'],
  },
])('keeps a mention and $name when saving an edit', async ({ body, html, keeps, keepsBody }) => {
  state.markdown = true;
  const mEvent = makeEvent(body, html);
  state.sendMessage.mockResolvedValue({ event_id: '$edit' });
  const onDone = vi.fn();
  render(<MessageEditor room={room} mEvent={mEvent} onDone={onDone} />);
  await act(async () => {
    Transforms.insertText(state.editor!, 'Hi ', { at: { path: [0, 0], offset: 0 } });
  });
  fireEvent.click(screen.getByText('Save'));
  await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
  const edit = state.sendMessage.mock.lastCall?.[2] as {
    'm.new_content': { body: string; formatted_body: string; 'm.mentions': unknown };
  };
  expect(edit['m.new_content']['m.mentions']).toEqual({ user_ids: ['@ada:example.org'] });
  if (keepsBody) expect(edit['m.new_content'].body).toContain(keepsBody);
  for (const fragment of [`Hi ${adaLink}`, ...keeps]) {
    expect(edit['m.new_content'].formatted_body).toContain(fragment);
  }
});
