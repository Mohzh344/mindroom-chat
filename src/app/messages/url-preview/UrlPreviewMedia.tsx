import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { IconButton, Spinner, Text } from 'folds';
import { useAvatarImage } from '../../avatars/useAvatarImage';
import { downloadCachedAttachment } from '../../event-store/cache/attachmentRepository';
import { getBlobSafeMimeType } from '../../lib/mimeTypes';
import { isNativeMediaShell } from '../../lib/nativeShell';
import { mxcUrlToHttp } from '../../matrix/mediaUrl';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { revealDirectionControls } from '../../ui/directional';
import { ImageOverlay } from '../content/ImageOverlay';
import { SERVER_THUMBNAIL_SIZE } from '../content/serverThumbnail';
import type { PreviewMedia } from './normalizePreview';
import { external } from './UrlPreview';
import * as css from './UrlPreviewCard.css';

const sizes = {
  hero: [SERVER_THUMBNAIL_SIZE.width, SERVER_THUMBNAIL_SIZE.height],
  tile: [640, 480],
  square: [256, 256],
  avatar: [96, 96],
} as const;
type Size = keyof typeof sizes;

export function usePreviewPicture(mxc: string | undefined, size: Size) {
  const mx = useMatrixClient();
  const authenticated = useMediaAuthentication();
  const [width, height] = sizes[size];
  return useAvatarImage(
    mxc
      ? (mxcUrlToHttp(
          mx,
          mxc,
          authenticated,
          width,
          height,
          size === 'avatar' ? 'crop' : 'scale',
          false
        ) ?? undefined)
      : undefined
  );
}

export function PreviewPicture({
  mxc,
  size,
  alt = '',
  wrapperClassName,
}: {
  mxc?: string;
  size: Size;
  alt?: string;
  wrapperClassName?: string;
}) {
  const { imageSrc, loading, onImageError } = usePreviewPicture(mxc, size);
  const picture = imageSrc ? (
    <img
      className={css.Picture}
      src={imageSrc}
      alt={revealDirectionControls(alt)}
      onError={onImageError}
    />
  ) : null;
  return wrapperClassName && (picture || loading) ? (
    <span className={wrapperClassName}>{picture}</span>
  ) : (
    picture
  );
}

function FullImage({ mxc, alt, close }: { mxc: string; alt: string; close: () => void }) {
  const mx = useMatrixClient();
  const authenticated = useMediaAuthentication();
  const { imageSrc, downloadBlob, loading, onImageError } = useAvatarImage(
    mxcUrlToHttp(mx, mxc, authenticated) ?? undefined
  );
  // When no image remains after fetching or decoding, dismiss the overlay and re-arm the zoom
  // button. The next click mounts a fresh loader, rather than keeping an invisible viewer open.
  useEffect(() => {
    if (!loading && !imageSrc) close();
  }, [close, imageSrc, loading]);
  return (
    <ImageOverlay
      src={imageSrc}
      downloadBlob={downloadBlob}
      alt={alt}
      requestClose={close}
      openWhileLoading={loading}
      onImageError={onImageError}
    />
  );
}

export function PreviewImage({
  mxc,
  alt,
  size,
  className,
  ratio,
}: {
  mxc: string;
  alt?: string;
  size: Size;
  className: string;
  ratio?: number;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const { imageSrc, loading, onImageError } = usePreviewPicture(mxc, size);
  const label = alt || t('sharedUi.urlPreview.openImage');
  const shownLabel = revealDirectionControls(label);
  return (
    <>
      {(imageSrc || loading) && (
        <div className={className} style={{ aspectRatio: ratio }}>
          {imageSrc && (
            <button
              type="button"
              className={css.Zoom}
              aria-label={shownLabel}
              onClick={() => setOpen(true)}
            >
              <img className={css.Picture} src={imageSrc} alt={shownLabel} onError={onImageError} />
            </button>
          )}
        </div>
      )}
      {open && <FullImage mxc={mxc} alt={label} close={close} />}
    </>
  );
}

function PlayTriangle({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M8 5v14l11-7z" fill="currentColor" />
    </svg>
  );
}

type Player = { embed: string; url: string } | { mxc: string; mimeType?: string };

function focusPlayer(player: HTMLIFrameElement | HTMLVideoElement | null) {
  // Don't steal focus if the reader moved to another control during the download.
  if (player && player.ownerDocument.activeElement === player.ownerDocument.body) {
    player.focus({ preventScroll: true });
  }
}

/** Mount only after a click. The attachment repository authenticates and aborts the download. */
function MxcPlayer({
  mxc,
  mimeType,
  title,
  retry,
}: {
  mxc: string;
  mimeType?: string;
  title: string;
  retry: () => void;
}) {
  const mx = useMatrixClient();
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    let objectUrl: string | undefined;
    const load = new AbortController();
    void downloadCachedAttachment(mx, { mxcUri: mxc, mimeType }, { signal: load.signal })
      .then((blob) => {
        if (load.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob.slice(0, blob.size, getBlobSafeMimeType(blob.type)));
        setSrc(objectUrl);
      })
      .catch(() => {
        if (!load.signal.aborted) retry();
      });
    return () => {
      load.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [mx, mxc, mimeType, retry]);
  return src ? (
    // Preview metadata has no captions field. The linked page may provide captions.
    // eslint-disable-next-line jsx-a11y/media-has-caption
    <video
      ref={focusPlayer}
      className={css.Player}
      src={src}
      title={title}
      controls
      tabIndex={0}
      autoPlay
      playsInline
      onError={retry}
    />
  ) : (
    <Spinner className={css.PlayControl} variant="Secondary" size="400" />
  );
}

export function PreviewPlayer({
  player,
  poster,
  title,
  className,
  small,
}: {
  player: Player;
  poster?: string;
  title: string;
  className: string;
  small?: boolean;
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<'ready' | 'playing' | 'error'>('ready');
  const youtube = 'embed' in player ? player : undefined;
  // YouTube requires an HTTP referrer, and native WebViews may hand iframe navigation to the OS.
  const externalPlayer = youtube && isNativeMediaShell();
  const play = status === 'playing';
  const caption = revealDirectionControls(title);
  const failed = useCallback(() => setStatus('error'), []);
  const buttonProps = {
    className: css.PlayButton,
    variant: 'Secondary',
    outlined: true,
    size: small ? '400' : '500',
    radii: 'Pill',
  } as const;
  return (
    <div className={className}>
      {play && youtube && !externalPlayer ? (
        <iframe
          ref={focusPlayer}
          className={css.Player}
          src={youtube.embed}
          title={caption}
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
          allowFullScreen
          referrerPolicy="strict-origin-when-cross-origin"
          sandbox="allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox"
        />
      ) : (
        <>
          <PreviewPicture mxc={poster} size={small ? 'tile' : 'hero'} />
          {externalPlayer ? (
            <IconButton
              as="a"
              href={youtube.url}
              {...external}
              {...buttonProps}
              aria-label={t('sharedUi.urlPreview.openYouTube')}
            >
              <PlayTriangle />
            </IconButton>
          ) : play && 'mxc' in player ? (
            <MxcPlayer {...player} title={caption} retry={failed} />
          ) : (
            <IconButton
              {...buttonProps}
              aria-label={t(
                status === 'error' ? 'sharedUi.videoContent.retry' : 'sharedUi.urlPreview.play'
              )}
              onClick={() => setStatus('playing')}
            >
              <PlayTriangle />
            </IconButton>
          )}
          {youtube && (
            <Text size="B300" className={css.PlayBadge}>
              YouTube
            </Text>
          )}
        </>
      )}
    </div>
  );
}

export function CompactYouTube({ url, poster }: { url: string; poster?: string }) {
  const { t } = useTranslation();
  return (
    <a
      href={url}
      {...external}
      className={css.Square}
      aria-label={t('sharedUi.urlPreview.openYouTube')}
    >
      <PreviewPicture mxc={poster} size="square" />
      <span className={css.PlayBadge}>
        <PlayTriangle size={14} />
      </span>
    </a>
  );
}

export function PostMedia({ media, title }: { media: PreviewMedia[]; title: string }) {
  const tiles = media.map(({ kind, url, thumbnail, width, height, alt, mimeType }, index) => {
    const single = media.length === 1;
    const className = single
      ? `${css.Media} ${css.Single}`
      : `${css.Tile} ${media.length === 3 && index === 0 ? css.TallTile : ''}`;
    return kind === 'image' ? (
      <PreviewImage
        key={url + index}
        mxc={url}
        alt={alt}
        size={single ? 'hero' : 'tile'}
        className={className}
        ratio={single && width && height ? Math.min(2.4, Math.max(1, width / height)) : undefined}
      />
    ) : (
      <PreviewPlayer
        key={url + index}
        player={{ mxc: url, mimeType }}
        poster={thumbnail}
        title={alt || title}
        className={className}
        small={!single}
      />
    );
  });
  const count = media.length;
  return count === 2 || count === 3 || count === 4 ? (
    <div className={css.Grid({ count })}>{tiles}</div>
  ) : (
    tiles
  );
}
