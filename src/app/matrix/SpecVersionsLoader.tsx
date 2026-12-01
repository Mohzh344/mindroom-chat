import { ReactNode, useCallback, useEffect, useState } from 'react';
import { type SpecVersions, specVersions } from './cs-api';

const EMPTY_VERSIONS: SpecVersions = { versions: [] };

type LoaderState =
  | { status: 'loading' }
  | { status: 'loaded'; versions: SpecVersions }
  | { status: 'error'; error: unknown };

type SpecVersionsLoaderProps = {
  baseUrl: string;
  /** The request function, for example one that adds the session's access token. */
  fetchFn?: typeof fetch;
  /** Shown while the server has not answered. */
  fallback?: () => ReactNode;
  /** Shown when the request failed; `ignore` continues as if the server listed no versions. */
  error?: (failure: unknown, retry: () => void, ignore: () => void) => ReactNode;
  /** Renders the app once the versions are known. */
  children(versions: SpecVersions): ReactNode;
};

/** Fetches the homeserver's supported spec versions and renders `children` with the answer. */
export function SpecVersionsLoader(props: SpecVersionsLoaderProps) {
  const { baseUrl, fetchFn, fallback, error: renderError, children } = props;
  const [state, setState] = useState<LoaderState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState({ status: 'loading' });
    specVersions(fetchFn ?? fetch, baseUrl, undefined, controller.signal).then(
      (versions) => {
        if (!controller.signal.aborted) setState({ status: 'loaded', versions });
      },
      (requestError: unknown) => {
        if (!controller.signal.aborted) setState({ status: 'error', error: requestError });
      }
    );
    return () => controller.abort();
  }, [baseUrl, fetchFn, attempt]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const ignore = useCallback(() => setState({ status: 'loaded', versions: EMPTY_VERSIONS }), []);

  if (state.status === 'loading') return fallback?.() ?? null;
  if (state.status === 'error') return renderError?.(state.error, retry, ignore) ?? null;
  return children(state.versions);
}
