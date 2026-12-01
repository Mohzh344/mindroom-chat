import { useEffect, useRef, useState, type ImgHTMLAttributes, type ReactNode } from 'react';
import classNames from 'classnames';
import { ImagePlaceholder } from './AuthenticatedImage.css';
import type { AvatarMediaClient } from './avatarMedia';
import { useAvatarImage } from './useAvatarImage';

type AuthenticatedImageProps = ImgHTMLAttributes<HTMLImageElement> & {
  /** Explicit Matrix client for callers rendered outside `MatrixClientProvider`. */
  client?: AvatarMediaClient;
  /** Shown when the image cannot load (or while loading if `showFallbackWhileLoading`). */
  fallback?: ReactNode;
  /** Render `fallback` during the initial fetch too, e.g. to keep an anchor labelled. */
  showFallbackWhileLoading?: boolean;
};

const numericDimension = (value: number | string | undefined): number | undefined =>
  typeof value === 'number' || (value !== undefined && /^\d+$/.test(value))
    ? Number(value)
    : undefined;

/**
 * An `<img>` whose `src` resolves through `useAvatarImage`, so homeserver media fetches with
 * `Authorization: Bearer` in the renderer when no service worker adds the header.
 */
export function AuthenticatedImage({
  src,
  client,
  alt = '',
  fallback = null,
  showFallbackWhileLoading = false,
  onError,
  className,
  style,
  width,
  height,
  loading: requestedLoading,
  ...props
}: AuthenticatedImageProps) {
  const sentinelRef = useRef<HTMLSpanElement>(null);
  const [inView, setInView] = useState(false);
  const waitForViewport =
    requestedLoading === 'lazy' && !inView && typeof IntersectionObserver === 'function';
  const { imageSrc, loading, deferred, onImageError } = useAvatarImage(
    src,
    client,
    waitForViewport
  );
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!deferred || !sentinel) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some(({ isIntersecting }) => isIntersecting)) return;
        setInView(true);
        observer.disconnect();
      },
      { rootMargin: '200px' }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [deferred]);

  const w = numericDimension(width);
  const h = numericDimension(height);
  const placeholderWidth = style?.width ?? (w === undefined ? width : `${w}px`);
  const placeholderHeight = style?.height ?? (h === undefined ? height : `${h}px`);
  // Like the <img>, a width constrained by max-width must shrink its auto height too.
  const attributeAspectRatio =
    style?.height === undefined &&
    style?.aspectRatio === undefined &&
    w !== undefined &&
    h !== undefined &&
    w > 0 &&
    h > 0
      ? `${w} / ${h}`
      : undefined;
  if (deferred || (requestedLoading === 'lazy' && loading)) {
    return (
      <span
        ref={sentinelRef}
        className={classNames(ImagePlaceholder, className)}
        style={{
          ...style,
          width: placeholderWidth,
          height: attributeAspectRatio ? undefined : placeholderHeight,
          aspectRatio: attributeAspectRatio ?? style?.aspectRatio,
        }}
        aria-hidden={showFallbackWhileLoading ? undefined : true}
      >
        {showFallbackWhileLoading ? fallback : null}
      </span>
    );
  }
  if (!imageSrc) return !loading || showFallbackWhileLoading ? fallback : null;
  return (
    <img
      {...props}
      className={className}
      style={style}
      width={width}
      height={height}
      loading={requestedLoading}
      src={imageSrc}
      alt={alt}
      onError={(event) => {
        onImageError();
        onError?.(event);
      }}
    />
  );
}
