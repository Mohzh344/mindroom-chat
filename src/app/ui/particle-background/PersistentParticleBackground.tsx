import React, {
  ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { MindRoomParticleBackground } from './ParticleBackground';
import * as css from './PersistentParticleBackground.css';

const RELEASE_DELAY_MS = 100;

type ParticleBackgroundHost = {
  acquire: () => () => void;
  splashRandom: () => number;
};

const PersistentParticleBackgroundContext = React.createContext<ParticleBackgroundHost | undefined>(
  undefined
);

export function PersistentParticleBackgroundProvider({ children }: { children: ReactNode }) {
  const requestCountRef = useRef(0);
  const mountedRef = useRef(false);
  const teardownRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const splashRollRef = useRef<number>(undefined);
  const [active, setActive] = useState(false);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(teardownRef.current);
      teardownRef.current = undefined;
    };
  }, []);

  const acquire = useCallback(() => {
    clearTimeout(teardownRef.current);
    teardownRef.current = undefined;
    requestCountRef.current += 1;
    setActive(true);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      requestCountRef.current = Math.max(0, requestCountRef.current - 1);

      // A router handoff can span commits and browser tasks, not just one microtask.
      if (!mountedRef.current || requestCountRef.current !== 0) return;
      teardownRef.current = setTimeout(() => {
        teardownRef.current = undefined;
        splashRollRef.current = undefined;
        setActive(false);
      }, RELEASE_DELAY_MS);
    };
  }, []);

  const splashRandom = useCallback(() => (splashRollRef.current ??= Math.random()), []);
  const host = useMemo(() => ({ acquire, splashRandom }), [acquire, splashRandom]);

  return (
    <PersistentParticleBackgroundContext value={host}>
      {active && (
        <div className={css.PersistentParticleBackground}>
          <MindRoomParticleBackground position="fixed" />
        </div>
      )}
      {children}
    </PersistentParticleBackgroundContext>
  );
}

type ParticleBackgroundSurfaceProps = {
  position?: 'absolute' | 'fixed';
};

export function ParticleBackgroundSurface({
  position = 'absolute',
}: ParticleBackgroundSurfaceProps) {
  const acquire = useContext(PersistentParticleBackgroundContext)?.acquire;

  useLayoutEffect(() => acquire?.(), [acquire]);

  if (acquire) return null;
  return <MindRoomParticleBackground position={position} />;
}

export function usePersistentParticleBackground(): boolean {
  return useContext(PersistentParticleBackgroundContext) !== undefined;
}

/** A lazy roll shared by every branded splash in one active background session. */
export function usePersistentSplashRandom(): (() => number) | undefined {
  return useContext(PersistentParticleBackgroundContext)?.splashRandom;
}
