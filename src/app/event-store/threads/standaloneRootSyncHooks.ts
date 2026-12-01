import type { MatrixEvent, Room } from 'matrix-js-sdk';

type Hooks = {
  notifyStandaloneRootRecovery(room: Room, events?: readonly MatrixEvent[]): void;
  reopenStandaloneRootScan(room: Room): void;
};

// A catalog can only exist once the lazy discovery module has registered its handlers.
let hooks: Hooks | undefined;
export const registerStandaloneRootSyncHooks = (handlers: Hooks) => {
  hooks = handlers;
};
export const notifyStandaloneRootRecovery: Hooks['notifyStandaloneRootRecovery'] = (room, events) =>
  hooks?.notifyStandaloneRootRecovery(room, events);
export const reopenStandaloneRootScan: Hooks['reopenStandaloneRootScan'] = (room) =>
  hooks?.reopenStandaloneRootScan(room);
