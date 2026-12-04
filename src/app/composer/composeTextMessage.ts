import { type IContent, MsgType } from 'matrix-js-sdk';
import { type Descendant, type Editor, Text } from 'slate';
import { type MessageCommand, sendsAsTyped, takeMessageCommand } from '../editor/messageCommand';
import { BlockType } from '../editor/types';
import { getMentions } from '../editor/utils';
import {
  customHtmlEqualsPlainText,
  messageBody,
  toMatrixCustomHTML,
  toPlainText,
  trimCustomHtml,
} from '../editor/output';

/** The message types `/me` and `/notice` pick. */
const MSGTYPE_BY_COMMAND: ReadonlyMap<MessageCommand, MsgType> = new Map([
  ['me', MsgType.Emote],
  ['notice', MsgType.Notice],
]);

const isBlankLine = (node: Descendant): boolean =>
  'type' in node &&
  node.type === BlockType.Paragraph &&
  node.children.every((child) => Text.isText(child) && child.text.trim() === '');

/**
 * Whether the composer holds only blank lines once any message command is off its start, a draft
 * `composeTextMessage` makes no message of. It stops at the first line that holds anything, so
 * it is cheap enough to ask at every change, which composing the message is not.
 */
export const holdsNoText = (editor: Editor, parseCommands = true): boolean =>
  (parseCommands ? takeMessageCommand(editor.children).document : editor.children).every(
    isBlankLine
  );

/**
 * The message the composer holds, or undefined when no text is left to send: the plain body,
 * HTML only when it says more than the body, and the mentions the text holds as pills.
 * `linkSchemes` are the extra URI schemes Markdown links may use, as received links may.
 */
export const composeTextMessage = (
  editor: Editor,
  markdown: boolean,
  ownUserId: string | undefined,
  linkSchemes?: readonly string[],
  parseCommands = true
): IContent | undefined => {
  const { command, document } = parseCommands
    ? takeMessageCommand(editor.children)
    : { command: undefined, document: editor.children };
  const msgtype = (command && MSGTYPE_BY_COMMAND.get(command)) ?? MsgType.Text;
  // `/plain` sends what was typed as it is, without reading Markdown in it.
  const asTyped = sendsAsTyped(command);
  const readMarkdown = markdown && !asTyped;
  const body = messageBody(toPlainText(document), readMarkdown);
  if (body === '') return undefined;
  const html = asTyped
    ? undefined
    : trimCustomHtml(toMatrixCustomHTML(document, { markdown: readMarkdown, linkSchemes }));

  // Intentional mentions (MSC3952): only the users and @room the composer holds as pills.
  const { users, room: mentionsRoom } = getMentions(editor, ownUserId);
  const mentions: { user_ids?: string[]; room?: boolean } = {};
  if (users.size > 0) mentions.user_ids = [...users];
  if (mentionsRoom) mentions.room = true;

  const formatted =
    html === undefined || customHtmlEqualsPlainText(html, body)
      ? {}
      : { format: 'org.matrix.custom.html', formatted_body: html };
  return { msgtype, body, ...formatted, 'm.mentions': mentions };
};

/** The message with `userId` among its intentional mentions, as a question to that agent is. */
export const withMention = (content: IContent, userId: string): IContent => {
  const mentions = content['m.mentions'] ?? {};
  const userIds = mentions.user_ids ?? [];
  if (userIds.includes(userId)) return content;
  return { ...content, 'm.mentions': { ...mentions, user_ids: [...userIds, userId] } };
};
