import { useEffect, useEffectEvent, useState } from 'react';
import { Spinner } from 'folds';
import { TextViewer } from '../viewers/TextViewer';
import { ViewerOverlay } from './FileContent';
import * as css from './FileRow.css';
import type { MatrixClient } from 'matrix-js-sdk';
import type { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import type { EventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { MAX_TEXT_HIGHLIGHT_LENGTH } from '../../rich-text/code/codeHighlightLimits';
import { decodeInlinePreviewText } from './fileTextPreview';
import {
  AttachmentByteLimitError,
  downloadCachedAttachment,
} from '../../event-store/cache/attachmentRepository';

const MAX_FILE_PREVIEW_BYTES = 1024 * 1024;
type ManualRequest = 'preview' | 'full';

export const inlineTextAttachmentKey = (
  client: MatrixClient,
  url: string,
  mimeType: string,
  encInfo: EncryptedAttachmentInfo | undefined
): string =>
  JSON.stringify([
    client.getHomeserverUrl(),
    client.getUserId(),
    url,
    mimeType,
    encInfo?.v,
    encInfo?.iv,
    encInfo?.key,
    encInfo?.hashes?.sha256,
  ]);

export function useInlineTextAttachment({
  client,
  url,
  mimeType,
  encInfo,
  owner,
  size,
  autoPreview,
}: {
  client: MatrixClient;
  url: string;
  mimeType: string;
  encInfo?: EncryptedAttachmentInfo;
  owner?: EventAttachmentOwner;
  size?: number;
  autoPreview: boolean;
}) {
  const [requested, setRequested] = useState<ManualRequest | null>();
  const [failed, setFailed] = useState<ManualRequest>();
  const [loaded, setLoaded] = useState<{ text: string } | 'binary' | 'oversize'>();
  const [showPreview, setShowPreview] = useState(false);
  const [viewerText, setViewerText] = useState<string>();
  const tooLarge = size !== undefined && size > MAX_FILE_PREVIEW_BYTES;
  const eligible =
    autoPreview && size !== undefined && size > 0 && size <= MAX_TEXT_HIGHLIGHT_LENGTH;
  // Undefined has not attempted a preview yet; null is idle after a click or a settled request.
  const request = requested === undefined && eligible ? 'auto' : requested;

  const load = useEffectEvent(async (intent: ManualRequest | 'auto', signal: AbortSignal) => {
    const source = { owner, mxcUri: url, mimeType, encryptedFile: encInfo && { ...encInfo, url } };
    const maxBytes = intent === 'auto' ? MAX_TEXT_HIGHLIGHT_LENGTH : MAX_FILE_PREVIEW_BYTES;
    const options = intent === 'full' ? { signal } : { signal, maxBytes };
    try {
      const blob = await downloadCachedAttachment(client, source, options).catch(
        (error: unknown) => {
          if (
            intent === 'preview' &&
            !signal.aborted &&
            error instanceof AttachmentByteLimitError
          ) {
            return downloadCachedAttachment(client, source, { signal });
          }
          throw error;
        }
      );
      if (signal.aborted) return;
      const bytes = await blob.arrayBuffer();
      if (signal.aborted) return;
      const text = decodeInlinePreviewText(bytes);
      const fits = blob.size <= MAX_FILE_PREVIEW_BYTES;
      setLoaded(text === undefined ? 'binary' : fits ? { text } : 'oversize');
      if (text !== undefined) {
        if (intent === 'full' || !fits) setViewerText(text);
        else setShowPreview(true);
      }
      setFailed(undefined);
    } catch {
      if (!signal.aborted && intent !== 'auto') setFailed(intent);
    } finally {
      if (!signal.aborted) setRequested(null);
    }
  });

  useEffect(() => {
    if (!request) return undefined;
    const controller = new AbortController();
    void load(request, controller.signal);
    return () => controller.abort();
  }, [client, request]);

  const text = typeof loaded === 'object' ? loaded.text : undefined;
  const canPreview = !tooLarge && typeof loaded !== 'string';
  const drawerOpen = showPreview || request === 'auto' || (request === 'preview' && canPreview);
  const togglePreview = () => {
    if (drawerOpen) {
      setRequested(null);
      setShowPreview(false);
    } else if (text !== undefined) setShowPreview(true);
    else setRequested('preview');
  };
  const open = (intent: ManualRequest) => {
    if (intent === 'full' && text !== undefined) setViewerText(text);
    else setRequested(intent);
  };
  const closeViewer = () => setViewerText(undefined);
  const renderViewer = (name: string, langName: string) =>
    viewerText !== undefined && (
      <ViewerOverlay label={name} onClose={closeViewer}>
        <TextViewer name={name} text={viewerText} langName={langName} requestClose={closeViewer} />
      </ViewerOverlay>
    );
  return {
    request,
    failed,
    text,
    canPreview,
    drawerOpen,
    togglePreview,
    canOpen: loaded !== 'binary',
    open,
    renderViewer,
  };
}

export function InlineTextAttachmentLoading() {
  return (
    <div className={css.FilePreviewLoading} aria-busy="true">
      <Spinner size="100" variant="Secondary" />
    </div>
  );
}
