import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { ClientEvent, SyncState, type MatrixClient } from 'matrix-js-sdk';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useSpecVersions } from '../matrix/hooks/useSpecVersions';
import {
  AvatarMediaClient,
  avatarNeedsFetch,
  canFetchAvatar,
  fetchAvatar,
  type FetchedAvatar,
  peekFetchedAvatar,
} from './avatarMedia';

// How the avatar gets its picture: straight from `src`, from a fetch with the access token
// (avatarMedia.ts), or not at all, in which case the fallback shows.
type Source = 'direct' | 'fetching' | 'fetched' | 'none';
// `failedAt` is the client's reconnect count when the picture failed to load.
type ImageState = {
  src: string | undefined;
  ownerKey: string;
  source: Source;
  image?: FetchedAvatar;
  retriedEvicted?: boolean;
  failedAt?: number;
};

type Reconnects = { count: number; listeners: Set<() => void> };
const reconnects = new WeakMap<AvatarMediaClient, Reconnects>();
const NO_RECONNECTS: Reconnects = { count: 0, listeners: new Set() };

/**
 * Counts the client's returns to a working sync (the first one and each after an outage), so a
 * picture that failed to load while the homeserver was out of reach is tried again.
 */
const getReconnects = (mx: AvatarMediaClient | undefined): Reconnects => {
  const emitter = mx as Partial<Pick<MatrixClient, 'on'>> | undefined;
  if (!mx || typeof emitter?.on !== 'function') return NO_RECONNECTS;
  let entry = reconnects.get(mx);
  if (!entry) {
    const created: Reconnects = { count: 0, listeners: new Set() };
    emitter.on(ClientEvent.Sync, (state: SyncState, previous: SyncState | null) => {
      const returned =
        state === SyncState.Prepared ||
        (state === SyncState.Syncing && previous !== SyncState.Syncing);
      if (!returned) return;
      created.count += 1;
      created.listeners.forEach((listener) => listener());
    });
    reconnects.set(mx, created);
    entry = created;
  }
  return entry;
};

/** Increments each time the client's sync recovers, so failed media loads can retry. */
export function useSyncReconnectCount(mx: AvatarMediaClient | undefined): number {
  const sync = getReconnects(mx);
  const subscribe = useCallback(
    (onChange: () => void) => {
      sync.listeners.add(onChange);
      return () => {
        sync.listeners.delete(onChange);
      };
    },
    [sync]
  );
  return useSyncExternalStore(subscribe, () => sync.count);
}

/** The active account's client, or undefined outside `MatrixClientProvider` (tests, previews). */
const useClientIfAny = (): AvatarMediaClient | undefined => {
  try {
    return useMatrixClient();
  } catch {
    return undefined;
  }
};

// The same account may be represented by different client objects across renders.
const clientOwnerKey = (mx: AvatarMediaClient | undefined): string => {
  try {
    return `${mx?.getHomeserverUrl?.() ?? ''}\0${mx?.getUserId?.() ?? ''}`;
  } catch {
    return '';
  }
};

const startFor = (
  src: string | undefined,
  mx: AvatarMediaClient | undefined,
  ownerKey: string,
  versions: ReturnType<typeof useSpecVersions>
): ImageState => {
  if (!src) return { src, ownerKey, source: 'none' };
  if (!mx) return { src, ownerKey, source: 'direct' };
  const image = peekFetchedAvatar(mx, src);
  if (image) return { src, ownerKey, source: 'fetched', image };
  return { src, ownerKey, source: avatarNeedsFetch(mx, src, versions) ? 'fetching' : 'direct' };
};

export type AvatarImage = {
  /** What the `<img>` shows; undefined while there is nothing to show, so the fallback renders. */
  imageSrc: string | undefined;
  /** Original bytes for saving when the display image was rasterized. */
  downloadBlob?: Blob;
  /** Whether an authenticated fetch for `src` is currently in flight. */
  loading: boolean;
  /** The caller asked to wait for the viewport, and this image needs a renderer fetch. */
  deferred: boolean;
  /** For the `<img>`'s `onError`. */
  onImageError: () => void;
};

/**
 * The picture for an avatar whose image is at `src`. When the page cannot load homeserver media
 * by itself, or the image fails, it is fetched with the account's access token instead. A new
 * account or `src` starts over: media URLs change once authenticated media is
 * available, and may change back. A picture that failed is tried again when the client's sync
 * recovers, since the homeserver may only have been out of reach.
 */
export function useAvatarImage(
  requestedSrc: string | undefined,
  clientOverride?: AvatarMediaClient,
  waitForViewport = false
): AvatarImage {
  const contextClient = useClientIfAny();
  const mx = clientOverride ?? contextClient;
  const ownerKey = clientOwnerKey(mx);
  const versions = useSpecVersions();
  // Direct URLs already have the browser's lazy loading. Only gate uncached renderer fetches.
  const deferred =
    waitForViewport &&
    !!requestedSrc &&
    !!mx &&
    avatarNeedsFetch(mx, requestedSrc, versions) &&
    !peekFetchedAvatar(mx, requestedSrc);
  const src = deferred ? undefined : requestedSrc;
  const [state, setState] = useState<ImageState>(() => startFor(src, mx, ownerKey, versions));
  const reconnectCount = useSyncReconnectCount(mx);
  const reconnectRef = useRef(reconnectCount);
  reconnectRef.current = reconnectCount;

  let current = state;
  const failedBeforeReconnect =
    state.source === 'none' && state.failedAt !== undefined && state.failedAt < reconnectCount;
  if (state.src !== src || state.ownerKey !== ownerKey || failedBeforeReconnect) {
    current = startFor(src, mx, ownerKey, versions);
    setState(current);
  }

  const fetching = current.source === 'fetching';
  const fetchForCurrentClient = useEffectEvent((url: string) => mx && fetchAvatar(mx, url));
  useEffect(() => {
    const pending = fetching && src ? fetchForCurrentClient(src) : undefined;
    if (!pending) return undefined;
    let mounted = true;
    void pending.then((image) => {
      if (!mounted) return;
      setState((prev) => {
        if (prev.src !== src || prev.ownerKey !== ownerKey) return prev;
        return image
          ? { ...prev, source: 'fetched', image }
          : { ...prev, source: 'none', failedAt: reconnectRef.current };
      });
    });
    return () => {
      mounted = false;
    };
  }, [fetching, src, ownerKey]);

  const onImageError = () =>
    setState((prev) => {
      if (prev.src !== src || prev.ownerKey !== ownerKey) return prev;
      if (prev.source !== 'direct' && prev.source !== 'fetched') return prev;
      if (src && mx) {
        // The direct load failed; homeserver media gets one more try with the token.
        if (prev.source === 'direct' && canFetchAvatar(mx, src)) {
          return { src, ownerKey, source: 'fetching' };
        }
        // A lazy image may not have decoded yet when the object URL is evicted.
        if (
          prev.source === 'fetched' &&
          !prev.retriedEvicted &&
          peekFetchedAvatar(mx, src)?.objectUrl !== prev.image?.objectUrl
        ) {
          return { src, ownerKey, source: 'fetching', retriedEvicted: true };
        }
      }
      return { src, ownerKey, source: 'none', failedAt: reconnectRef.current };
    });

  const image = current.source === 'fetched' ? current.image : undefined;
  const imageSrc = current.source === 'direct' ? src : image?.objectUrl;
  return { imageSrc, downloadBlob: image?.downloadBlob, loading: fetching, deferred, onImageError };
}
