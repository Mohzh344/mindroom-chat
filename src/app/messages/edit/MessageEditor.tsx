import { KeyboardEvent, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai';
import { matchesHotkey } from '../../shortcuts/shortcuts';
import { type IContent, type MatrixEvent, RelationType, type Room } from 'matrix-js-sdk';
import { type Descendant, Editor, Transforms } from 'slate';
import { ReactEditor } from 'slate-react';
import { Box, Button, Spinner, Text, color, config } from 'folds';
import { createParagraphElement, getMentions, getPrevWorldRange } from '../../editor/utils';
import {
  customHtmlEqualsPlainText,
  messageBody,
  toMatrixCustomHTML,
  toPlainText,
  trimCustomHtml,
} from '../../editor/output';
import { htmlHasEditorAtoms, htmlToEditorInput } from '../../editor/input';
import { renderComposerMarkdown } from '../../rich-text/markdown/composerMarkdown';
import { CustomEditor, useEditor } from '../../editor/Editor';
import {
  AutocompletePrefix,
  type AutocompleteQuery,
  getAutocompleteQuery,
} from '../../editor/autocomplete/autocompleteQuery';
import { EmoticonAutocomplete } from '../../editor/autocomplete/EmoticonAutocomplete';
import { useComposingCheck } from '../../lib/hooks/useComposingCheck';
import { useImagePackRooms } from '../../emoji/useImagePackRooms';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useSettingValue } from '../../preferences/useSettingValue';
import { settingsAtom } from '../../preferences/settings';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { mobileOrTablet } from '../../lib/user-agent';
import { useOptionalClientConfig } from '../../config/useClientConfig';
import { trimReplyFromBody } from '../../matrix/room';
import { buildEditContent } from './longEdit';
import { useEditableContent } from './useEditableContent';
import { TEXT_MSGTYPES } from '../../event-store/timeline/timelineRowTypes';
import { keepThreadForkRef } from '../../event-store/threads/threadFork';

const CUSTOM_HTML = 'org.matrix.custom.html';

/**
 * The lines the editor starts with: the message's HTML, as Markdown source when Markdown is on,
 * or one line per line of its body when it has no HTML. A reply fallback is not part of the text.
 */
export const getEditorDocument = (
  content: Record<string, unknown>,
  markdown: boolean,
  linkSchemes?: readonly string[]
): Descendant[] => {
  const html = content.format === CUSTOM_HTML ? content.formatted_body : undefined;
  const body = typeof content.body === 'string' ? trimReplyFromBody(content.body) : '';
  if (typeof html === 'string' && html.trim() !== '') {
    const matchesSource =
      markdown &&
      body &&
      !htmlHasEditorAtoms(html) &&
      renderComposerMarkdown(body, linkSchemes).trimEnd() === html.trimEnd();
    if (!matchesSource) return htmlToEditorInput(html, markdown);
  }
  return body.split('\n').map((line) => createParagraphElement(line));
};

/**
 * The `m.new_content` of an edit: the plain body, HTML only when it says more than the body,
 * and the people the text mentions (MSC3952). Undefined when no text is left.
 */
export const getEditedContent = (
  editor: Editor,
  markdown: boolean,
  msgtype: string,
  ownUserId?: string,
  linkSchemes?: readonly string[]
): IContent | undefined => {
  const body = messageBody(toPlainText(editor.children), markdown);
  if (body === '') return undefined;
  const html = trimCustomHtml(toMatrixCustomHTML(editor.children, { markdown, linkSchemes }));
  const mentioned = getMentions(editor, ownUserId);
  const mentions: { user_ids?: string[]; room?: boolean } = {};
  if (mentioned.users.size > 0) mentions.user_ids = [...mentioned.users];
  if (mentioned.room) mentions.room = true;
  const formatting = customHtmlEqualsPlainText(html, body)
    ? {}
    : { format: CUSTOM_HTML, formatted_body: html };
  return { msgtype, body, ...formatting, 'm.mentions': mentions };
};

/** True when saving would send the text the message already has. */
export const isUnchanged = (before: Record<string, unknown>, after: IContent): boolean =>
  before.body === after.body &&
  (before.format === CUSTOM_HTML && typeof before.formatted_body === 'string'
    ? before.formatted_body.trimEnd()
    : undefined) ===
    (typeof after.formatted_body === 'string' ? after.formatted_body.trimEnd() : undefined);

/** The message being edited, and what to do once the edit is saved or dropped. */
type EditSession = { room: Room; mEvent: MatrixEvent; onDone: () => void };

function EditorButtons({
  busy,
  onSave,
  onCancel,
}: {
  busy: boolean;
  onSave?: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Box gap="200" alignItems="Center">
      {onSave && (
        <Button
          type="button"
          size="300"
          radii="300"
          variant="Primary"
          disabled={busy}
          before={busy ? <Spinner size="50" variant="Primary" fill="Solid" /> : undefined}
          onClick={onSave}
        >
          <Text size="B300">{t('featureUi.room.message.messageEditor.save')}</Text>
        </Button>
      )}
      <Button
        type="button"
        size="300"
        radii="300"
        variant="Secondary"
        fill="Soft"
        disabled={busy}
        onClick={onCancel}
      >
        <Text size="B300">{t('featureUi.room.message.messageEditor.cancel')}</Text>
      </Button>
    </Box>
  );
}

/** The editor once the text it starts from is known. */
function LoadedMessageEditor({
  room,
  mEvent,
  content,
  onDone,
}: EditSession & { content: Record<string, unknown> }) {
  const editor = useEditor();
  const isMarkdown = useSettingValue(settingsAtom, 'isMarkdown');
  const enterForNewline = useSettingValue(settingsAtom, 'enterForNewline');
  const linkSchemes = useOptionalClientConfig()?.messageRendering?.additionalAllowedUriSchemes;
  // Read once: later setting changes must not reset what is being typed.
  const [startDocument] = useState(() => getEditorDocument(content, isMarkdown, linkSchemes));
  const [status, setStatus] = useState<'editing' | 'saving' | 'failed'>('editing');
  const saving = status === 'saving';
  const client = useMatrixClient();
  const composing = useComposingCheck();
  const { t } = useTranslation();
  // `:shortcode` suggestions, as in the composer: the room's, its spaces' and the server's packs.
  const packRooms = useImagePackRooms(room.roomId, useAtomValue(roomToParentsAtom));
  const [emoticonQuery, setEmoticonQuery] = useState<AutocompleteQuery<string>>();
  const [emoticonsShown, setEmoticonsShown] = useState(false);
  const closeEmoticons = useCallback(() => setEmoticonQuery(undefined), []);
  const syncEmoticonQuery = useCallback(() => {
    const range = getPrevWorldRange(editor);
    setEmoticonQuery(
      range ? getAutocompleteQuery(editor, range, [AutocompletePrefix.Emoticon]) : undefined
    );
  }, [editor]);
  const emoticonMenuOpen = emoticonQuery !== undefined && emoticonsShown;

  // Typing moves here when the editor opens, with the caret after the text.
  useEffect(() => {
    Transforms.select(editor, Editor.end(editor, []));
    ReactEditor.focus(editor);
  }, [editor]);

  const save = useCallback(async () => {
    const eventId = mEvent.getId();
    if (!eventId || saving) return;
    // Imported HTML can round-trip differently even when the document has not changed.
    if (JSON.stringify(editor.children) === JSON.stringify(startDocument)) {
      onDone();
      return;
    }
    const msgtype =
      typeof content.msgtype === 'string' && TEXT_MSGTYPES.has(content.msgtype)
        ? content.msgtype
        : 'm.text';
    const edited = getEditedContent(
      editor,
      isMarkdown,
      msgtype,
      client.getUserId() ?? undefined,
      linkSchemes
    );
    if (!edited) return;
    if (isUnchanged(content, edited)) {
      onDone();
      return;
    }
    setStatus('saving');
    try {
      // A fork's root stays a fork: MindRoom reads the reference from the edited message.
      const newContent = keepThreadForkRef(mEvent.getOriginalContent(), edited);
      const edit = await buildEditContent(client, room, newContent, {
        rel_type: RelationType.Replace,
        event_id: eventId,
      });
      await client.sendMessage(room.roomId, mEvent.threadRootId ?? null, edit as never);
      onDone();
    } catch {
      setStatus('failed');
    }
  }, [
    client,
    content,
    editor,
    isMarkdown,
    linkSchemes,
    mEvent,
    onDone,
    room,
    saving,
    startDocument,
  ]);

  const handleKeyDown = useCallback(
    (evt: KeyboardEvent<HTMLDivElement>) => {
      // slate-react 0.138.3+ forwards onKeyDown even in readOnly mode; ignore keys while saving.
      if (saving || composing(evt.nativeEvent)) return;
      if (matchesHotkey('escape', evt.nativeEvent)) {
        // Escape leaves the edit only; the thread or dialog around it stays open.
        evt.preventDefault();
        evt.stopPropagation();
        onDone();
        return;
      }
      // With suggestions open, Enter picks one (the menu listens for it) instead of saving.
      if (emoticonMenuOpen && matchesHotkey('enter', evt.nativeEvent)) {
        evt.preventDefault();
        return;
      }
      const saveKey = enterForNewline || mobileOrTablet() ? 'mod+enter' : 'enter';
      if (matchesHotkey(saveKey, evt.nativeEvent)) {
        evt.preventDefault();
        void save();
      }
    },
    [composing, emoticonMenuOpen, enterForNewline, onDone, save, saving]
  );

  return (
    <Box direction="Column" gap="200" style={{ paddingBlock: config.space.S100 }}>
      {emoticonQuery && (
        <EmoticonAutocomplete
          editor={editor}
          query={emoticonQuery}
          packRooms={packRooms}
          onSuggestionsChange={setEmoticonsShown}
          requestClose={closeEmoticons}
        />
      )}
      <CustomEditor
        editor={editor}
        initialValue={startDocument}
        editableName="MessageEditor"
        styleMarkdown={isMarkdown}
        linkSchemes={linkSchemes}
        ariaLabel={t('mindroomUi.messages.mindroomMessage.editMessage')}
        placeholder={t('featureUi.room.message.messageEditor.editMessage')}
        readOnly={saving}
        maxHeight="40vh"
        onKeyDown={handleKeyDown}
        onKeyUp={syncEmoticonQuery}
      />
      {status === 'failed' && (
        <Text role="alert" size="T200" style={{ color: color.Critical.Main }}>
          {t('threadActions.failed')}
        </Text>
      )}
      <EditorButtons busy={saving} onSave={() => void save()} onCancel={onDone} />
    </Box>
  );
}

/**
 * Edits a text message in place, in the composer's rich text editor, and sends the edit as an
 * `m.replace` event. It starts from the latest text, whole for a message sent as a long text,
 * and an edit too large for one event is sent as a long text too.
 */
export function MessageEditor({ room, mEvent, onDone }: EditSession) {
  const { t } = useTranslation();
  const editable = useEditableContent(room, mEvent);
  if (editable.content) {
    return (
      <LoadedMessageEditor room={room} mEvent={mEvent} content={editable.content} onDone={onDone} />
    );
  }
  return (
    <Box direction="Column" gap="200" style={{ paddingBlock: config.space.S100 }}>
      {editable.failed ? (
        <Text role="alert" size="T200" style={{ color: color.Critical.Main }}>
          {t('threadActions.failed')}
        </Text>
      ) : (
        <Spinner size="200" variant="Secondary" />
      )}
      <EditorButtons busy={false} onCancel={onDone} />
    </Box>
  );
}
