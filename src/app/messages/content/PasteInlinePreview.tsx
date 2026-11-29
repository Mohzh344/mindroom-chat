import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, Icons, Text } from 'folds';
import classNames from 'classnames';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getEventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { CodeBlockView } from '../../rich-text/code/CodeBlockView';
import * as code from '../../rich-text/CustomHtml.css';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import type { PasteAttachmentMatch } from '../pasteAttachments';
import { FileDownloadButton } from './FileHeader';
import {
  InlineTextAttachmentLoading,
  inlineTextAttachmentKey,
  useInlineTextAttachment,
} from './useInlineTextAttachment';
import * as file from './FileRow.css';
import * as css from './PasteInlinePreview.css';

type Props = { match: PasteAttachmentMatch; chars: number; autoPreview: boolean };

export function PasteInlinePreview(props: Props) {
  const client = useMatrixClient();
  const { mxcUri, mimeType, encryptedFile } = props.match.attachment;
  return (
    <PastePreview
      key={inlineTextAttachmentKey(client, mxcUri, mimeType, encryptedFile)}
      client={client}
      {...props}
    />
  );
}

function PastePreview({
  client,
  match,
  chars,
  autoPreview,
}: Props & { client: ReturnType<typeof useMatrixClient> }) {
  const { t } = useTranslation();
  const locale = useAppLanguageCode();
  const { mxcUri: url, mimeType, size, fileName, encryptedFile: encInfo } = match.attachment;
  const owner = getEventAttachmentOwner(match.event);
  const media = useInlineTextAttachment({
    client,
    url,
    mimeType,
    size,
    encInfo,
    owner,
    autoPreview,
  });
  const { text, request, failed, canPreview } = media;
  const format = (count: number) => count.toLocaleString(locale);
  const label = (name: 'lineCount' | 'showAllLines', count: number) =>
    t(`mindroomUi.messages.pasteInline.${name}`, { count, formattedCount: format(count) });
  const frame = (actions: ReactNode, body?: ReactNode, lineCount?: number) => (
    <div
      className={classNames(file.FileCard, code.MarginSpaced, css.Preview)}
      data-paste-preview=""
    >
      <div className={code.CodeBlockHeader}>
        <div className={css.Label}>
          <Icon size="100" src={Icons.File} />
          <div className={css.Description}>
            <Text size="T300" as="span">
              {t('mindroomUi.messages.mindroomHtmlBlocks.pastedText')}
            </Text>
            <Text size="T200" as="span" className={css.Meta}>
              {t('mindroomUi.messages.pasteInline.chars', { formattedCount: format(chars) })}
              {lineCount !== undefined && ` · ${label('lineCount', lineCount)}`}
            </Text>
          </div>
        </div>
        <div className={code.CodeBlockActions} data-code-block-actions="">
          {actions}
        </div>
      </div>
      {body}
    </div>
  );
  const download = (
    <FileDownloadButton
      filename={fileName}
      url={url}
      mimeType={mimeType}
      encInfo={encInfo}
      owner={owner}
    />
  );
  if (text !== undefined && canPreview) {
    return (
      <CodeBlockView
        source={text}
        plainText
        copyLabel={t('mindroomUi.messages.pasteInline.copy')}
        collapsedLines={5}
        expandedMaxHeight="18.75rem"
        disclosureClassName={css.Footer}
        disclosureLabel={(expanded, lineCount) =>
          expanded
            ? t('mindroomUi.messages.pasteInline.showLess')
            : label('showAllLines', lineCount)
        }
        renderLayout={({ copyAction, sourceBody, lineCount }) =>
          frame(
            <>
              {copyAction}
              {download}
            </>,
            sourceBody,
            lineCount
          )
        }
      />
    );
  }
  return (
    <>
      {frame(
        download,
        request ? (
          <InlineTextAttachmentLoading />
        ) : media.canOpen ? (
          <button
            type="button"
            className={classNames(code.CodeBlockAction, css.Footer)}
            onClick={() => media.open(canPreview ? 'preview' : 'full')}
          >
            {failed
              ? t('mindroomUi.messages.mindroomPasteAttachmentContent.retry')
              : t(
                  canPreview
                    ? 'mindroomUi.messages.pasteInline.loadPreview'
                    : 'mindroomUi.messages.mindroomPasteAttachmentContent.open'
                )}
          </button>
        ) : undefined
      )}
      {media.renderViewer(fileName, 'text')}
    </>
  );
}
