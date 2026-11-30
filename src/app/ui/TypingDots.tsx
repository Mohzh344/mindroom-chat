import { useRef } from 'react';
import { usePauseAnimationWhenHidden } from '../lib/hooks/usePauseWhenHidden';
import * as css from './TypingDots.css';

/** Three dots that take turns rising, the usual sign that someone is writing. */
export function TypingDots() {
  const ref = useRef<HTMLSpanElement>(null);
  usePauseAnimationWhenHidden(ref);
  return (
    <span ref={ref} className={css.TypingDots} aria-hidden>
      <span className={css.TypingDot} />
      <span className={css.TypingDot} />
      <span className={css.TypingDot} />
    </span>
  );
}
