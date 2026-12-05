import type { MatrixEvent } from 'matrix-js-sdk';
import { getEventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { getLongTextSource } from '../../matrix/protocol/longText';
import { trimReplyFromBody } from '../../matrix/room';
import { formatMarkdownTextBodyAsHtml } from '../html/blocks';

export const getRenderableLongTextSource = (
  bodyContent: Record<string, unknown>,
  fromMindroomAgent: boolean,
  event?: MatrixEvent
) => {
  const candidate = getLongTextSource(bodyContent);
  if (!candidate) return undefined;
  const source = { ...candidate, owner: getEventAttachmentOwner(event) };
  const { previewContent } = source;
  if (
    (typeof previewContent.formatted_body === 'string' &&
      previewContent.formatted_body.length > 0) ||
    typeof previewContent.body !== 'string'
  ) {
    return source;
  }
  const formattedBody = formatMarkdownTextBodyAsHtml(
    trimReplyFromBody(previewContent.body),
    fromMindroomAgent
  );
  return formattedBody
    ? {
        ...source,
        previewContent: {
          ...previewContent,
          format: 'org.matrix.custom.html',
          formatted_body: formattedBody,
        },
      }
    : source;
};
