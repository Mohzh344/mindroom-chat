import type { Room } from 'matrix-js-sdk';
import { StateEvent } from './types/room';

export const hasVia = (content: Record<string, unknown>): boolean => {
  const { via } = content;
  return Array.isArray(via) && via.length > 0 && via.every((server) => typeof server === 'string');
};

/** The rooms a Space or chat room lists as children. */
export const getSpaceChildIds = (space: Room): string[] =>
  (space.currentState?.getStateEvents(StateEvent.SpaceChild) ?? [])
    .filter((event) => hasVia(event.getContent()) && !!event.getStateKey())
    .map((event) => event.getStateKey() as string);
