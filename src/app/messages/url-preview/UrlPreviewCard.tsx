import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { Box, Icon, IconButton, Icons, Scroll, Text, as } from 'folds';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { coalesceOnNextFrame } from '../../lib/nextPaint';
import { revealDirectionControls } from '../../ui/directional';
import { UrlPreview, external } from './UrlPreview';
import { normalizePreview } from './normalizePreview';
import { fetchUrlPreview, peekUrlPreview } from './urlPreviewCache';
import { SocialPostCard } from './SocialPostCard';
import { CompactYouTube, PreviewImage, PreviewPlayer } from './UrlPreviewMedia';
import * as css from './UrlPreview.css';
import * as holderCss from './UrlPreviewCard.css';

type UrlPreviewCardProps = { url: string; ts: number; compact?: boolean };

/** The homeserver's preview of one link; renders nothing when the server has none. */
export const UrlPreviewCard = as<'div', UrlPreviewCardProps>(
  ({ url, ts, compact = false, ...props }, ref) => {
    const mx = useMatrixClient();
    const { t } = useTranslation();
    const [loaded, setLoaded] = useState(() => ({ mx, url, ts, raw: peekUrlPreview(mx, url, ts) }));
    const raw =
      loaded.mx === mx && loaded.url === url && loaded.ts === ts
        ? loaded.raw
        : peekUrlPreview(mx, url, ts);
    useEffect(() => {
      const cached = peekUrlPreview(mx, url, ts);
      if (cached !== undefined) {
        setLoaded((current) =>
          current.mx === mx && current.url === url && current.ts === ts && current.raw === cached
            ? current
            : { mx, url, ts, raw: cached }
        );
        return undefined;
      }
      let cancelled = false;
      void fetchUrlPreview(mx, url, ts).then(
        (data) => {
          if (!cancelled) setLoaded({ mx, url, ts, raw: data });
        },
        () => undefined
      );
      return () => {
        cancelled = true;
      };
    }, [mx, url, ts]);
    if (raw === undefined) return null;
    const preview = normalizePreview(raw, url, { compact });
    if (preview.isEmpty || !preview.url || !preview.host) return null;
    const {
      url: destination,
      host,
      post,
      variant,
      title,
      description,
      siteName,
      imageMxc,
      imageAlt,
      imageWidth,
      imageHeight,
      videoMxc,
      videoType,
      embedUrl,
    } = preview;
    const rich =
      !compact && (!!post || variant === 'youtube' || variant === 'video' || variant === 'banner');
    const heading = title || destination;
    const alt = imageAlt ?? title;
    const heroRatio =
      imageWidth && imageHeight
        ? Math.min(2.4, Math.max(1.25, imageWidth / imageHeight))
        : undefined;
    const lines = compact || variant === 'compact' ? 2 : 4;
    return (
      <UrlPreview ref={ref} {...props} rich={rich}>
        {post ? (
          <SocialPostCard post={post} url={destination} host={host} compact={compact} />
        ) : (
          <>
            {embedUrl &&
              (compact ? (
                <CompactYouTube url={destination} poster={imageMxc} />
              ) : (
                <PreviewPlayer
                  player={{ embed: embedUrl, url: destination }}
                  poster={imageMxc}
                  title={heading}
                  className={holderCss.Media}
                />
              ))}
            {variant === 'video' && videoMxc && (
              <PreviewPlayer
                key={videoMxc}
                player={{ mxc: videoMxc, mimeType: videoType }}
                poster={imageMxc}
                title={heading}
                className={holderCss.Media}
              />
            )}
            {(variant === 'banner' || variant === 'compact') && imageMxc && (
              <PreviewImage
                mxc={imageMxc}
                alt={alt}
                size={rich ? 'hero' : 'square'}
                ratio={rich ? heroRatio : undefined}
                className={rich ? holderCss.Media : holderCss.Square}
              />
            )}
            <Box className={css.Body} direction="Column" gap="100" justifyContent="Center">
              <Text size="B300" priority="300" className={css.Destination}>
                <bdi>{revealDirectionControls(host)}</bdi>
                {siteName && siteName.toLowerCase() !== host.toLowerCase() && (
                  <>
                    {' '}
                    <span className={css.Publisher}>
                      {'· '}
                      <bdi>{revealDirectionControls(siteName)}</bdi>
                    </span>
                  </>
                )}
              </Text>
              <Text
                as="a"
                size="T300"
                href={destination}
                {...external}
                className={`${css.Title} ${css.Link} ${css.Clamp({ lines: 2 })}`}
              >
                {revealDirectionControls(heading)}
              </Text>
              {description && (
                <Text as="p" size="T200" priority="300" className={css.Clamp({ lines })}>
                  {revealDirectionControls(description)}
                </Text>
              )}
              {embedUrl && !compact && (
                <Text
                  as="a"
                  size="B300"
                  priority="300"
                  href={destination}
                  {...external}
                  className={css.Link}
                >
                  {t('sharedUi.urlPreview.openYouTube')}
                </Text>
              )}
            </Box>
          </>
        )}
      </UrlPreview>
    );
  }
);

type Overflow = { back: boolean; forward: boolean };

type HolderEdgeProps = { side: 'Left' | 'Right'; label: string; onClick: () => void };

/** The fade over one edge of the row and the arrow that scrolls toward it. */
function HolderEdge({ side, label, onClick }: HolderEdgeProps) {
  return (
    <>
      <div className={holderCss.UrlPreviewHolderGradient({ position: side })} />
      <IconButton
        aria-label={label}
        onClick={onClick}
        className={holderCss.UrlPreviewHolderBtn({ position: side })}
        size="300"
        radii="Pill"
        variant="Secondary"
        outlined
      >
        <Icon size="300" src={side === 'Left' ? Icons.ArrowLeft : Icons.ArrowRight} />
      </IconButton>
    </>
  );
}

/** Horizontal row of link previews with arrow buttons where more cards are out of view. */
export const UrlPreviewHolder = as<'div'>(({ children, className, ...props }, ref) => {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState<Overflow>({
    back: false,
    forward: false,
  });

  const measure = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const width = scroll.clientWidth;
    const maxScroll = Math.max(0, scroll.scrollWidth - width);
    // RTL layouts report negative offsets; elastic overscroll can leave either range briefly.
    const sign = getComputedStyle(scroll).direction === 'rtl' ? -1 : 1;
    const position = Math.min(maxScroll, Math.max(0, sign * scroll.scrollLeft));
    const scrollable = width > 0 && maxScroll > 1;
    const next = {
      back: scrollable && position > 1,
      forward: scrollable && maxScroll - position > 1,
    };
    setOverflow((current) =>
      current.back === next.back && current.forward === next.forward ? current : next
    );
  }, []);

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return undefined;
    measure();
    const { schedule, cancel } = coalesceOnNextFrame(measure);
    const observer = new ResizeObserver(schedule);
    observer.observe(scroll);
    // A late card can mount without changing the row or viewport size.
    const mutationObserver = new MutationObserver(schedule);
    if (scroll.firstElementChild) {
      observer.observe(scroll.firstElementChild);
      mutationObserver.observe(scroll.firstElementChild, { childList: true });
    }
    scroll.addEventListener('scroll', measure, { passive: true });
    return () => {
      observer.disconnect();
      mutationObserver.disconnect();
      cancel();
      scroll.removeEventListener('scroll', measure);
    };
  }, [measure]);

  const scrollBy = (direction: 1 | -1) => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const sign = getComputedStyle(scroll).direction === 'rtl' ? -1 : 1;
    scroll.scrollTo({
      left: scroll.scrollLeft + direction * sign * (scroll.clientWidth / 1.3),
      behavior: 'smooth',
    });
  };

  return (
    <Box
      direction="Column"
      {...props}
      className={classNames(holderCss.UrlPreviewHolderRoot, className)}
      ref={ref}
    >
      {overflow.back && (
        <HolderEdge
          side="Left"
          label={t('sharedUi.urlPreviewHolder.previous')}
          onClick={() => scrollBy(-1)}
        />
      )}
      <Scroll
        ref={scrollRef}
        className={holderCss.UrlPreviewHolderScroll}
        direction="Horizontal"
        size="0"
        visibility="Hover"
        hideTrack
      >
        <Box shrink="No" alignItems="Center" gap="200" className={holderCss.UrlPreviewHolderTrack}>
          {children}
        </Box>
      </Scroll>
      {overflow.forward && (
        <HolderEdge
          side="Right"
          label={t('sharedUi.urlPreviewHolder.next')}
          onClick={() => scrollBy(1)}
        />
      )}
    </Box>
  );
});
