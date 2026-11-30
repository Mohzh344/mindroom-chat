import { type HTMLAttributes, useLayoutEffect, useRef, useState } from 'react';

const DISMISS_MS = 6_000;

/** A new notice identity starts a fresh countdown; moving its portal preserves remaining time. */
export function useNoticeCountdown(
  notice: object | undefined,
  slot: HTMLElement | null,
  dismiss: () => void,
  focus: 'all' | ':focus-visible'
) {
  const [interaction, setInteraction] = useState({ slot, hovered: false, focused: false });
  const paused = interaction.hovered || interaction.focused;
  if (interaction.slot !== slot || (!notice && paused)) {
    setInteraction({ slot, hovered: false, focused: false });
  }

  const trackRef = useRef<HTMLDivElement>(null);
  const countdown = useRef({ notice, remaining: DISMISS_MS });
  useLayoutEffect(() => {
    if (countdown.current.notice !== notice) countdown.current = { notice, remaining: DISMISS_MS };
    const time = countdown.current;
    const track = trackRef.current;
    // Align a newly mounted track before paint, including when the portal changes slots.
    if (track && !track.style.animationDelay) {
      track.style.animationDelay = `${time.remaining - DISMISS_MS}ms`;
    }
    if (!notice || paused) return undefined;
    const start = performance.now();
    const timer = window.setTimeout(dismiss, time.remaining);
    return () => {
      window.clearTimeout(timer);
      time.remaining = Math.max(0, time.remaining - (performance.now() - start));
    };
  }, [dismiss, notice, paused, slot]);

  const interact = (key: 'hovered' | 'focused', value: boolean) =>
    setInteraction((state) => ({ ...state, [key]: value }));
  const interactionProps = {
    onPointerEnter: ({ pointerType }) => {
      if (pointerType !== 'touch') interact('hovered', true);
    },
    onPointerLeave: () => interact('hovered', false),
    onFocus: ({ target }) => interact('focused', focus === 'all' || target.matches(focus)),
    onBlur: ({ currentTarget, relatedTarget }) => {
      if (!currentTarget.contains(relatedTarget)) interact('focused', false);
    },
  } satisfies HTMLAttributes<HTMLElement>;
  const trackStyle = {
    animationDuration: `${DISMISS_MS}ms`,
    animationPlayState: paused ? 'paused' : 'running',
  } as const;
  return { interactionProps, trackProps: { ref: trackRef, style: trackStyle } };
}
