import { useRef, useState } from 'react';
import { atom, useAtom, useAtomValue } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { canvasesEnabled } from '../config/canvases';
import { useClientConfig } from '../config/useClientConfig';
import { useShowLocalMindroom } from '../local-mindroom/useShowLocalMindroom';
import { type BooleanAccountSetting, setPluginRailTabShown } from '../preferences/accountSettings';
import {
  type AccountSettingsPatch,
  useAccountSettings,
  useSetAccountSettings,
} from '../matrix/hooks/useAccountSettings';
import { useOptionalMatrixClient } from '../matrix/hooks/useMatrixClient';

/** The icon rail buttons each person can hide in Settings. */
export type RailButton =
  | 'direct'
  | 'threads'
  | 'canvases'
  | 'usage'
  | 'explore'
  | 'createSpace'
  | 'search'
  | 'localMindroom'
  | 'help';

export type RailButtons = Record<RailButton, boolean>;

/** Configurable rail buttons in top-to-bottom rail order. */
export const RAIL_BUTTON_ORDER: readonly RailButton[] = [
  'direct',
  'threads',
  'canvases',
  'usage',
  'explore',
  'createSpace',
  'search',
  'localMindroom',
  'help',
];

/** The `io.mindroom.settings` switch that shows or hides each button. */
export const RAIL_BUTTON_SETTING: Record<RailButton, BooleanAccountSetting> = {
  direct: 'showDirectInSidebar',
  threads: 'showThreadsInSidebar',
  canvases: 'showCanvasesInSidebar',
  usage: 'showUsageInSidebar',
  explore: 'showExploreInSidebar',
  createSpace: 'showCreateSpaceInSidebar',
  search: 'showSearchInSidebar',
  localMindroom: 'showLocalMindroomInSidebar',
  help: 'showHelpInSidebar',
};

type PendingRailButtonEntry = {
  value: boolean;
  token: symbol;
};

/** Optimistic visibility overrides for rail button writes still awaiting sync echo, scoped by client. */
export type PendingRailButtons = {
  client?: MatrixClient;
  entries: Partial<Record<RailButton, PendingRailButtonEntry>>;
  pluginTabs: Partial<Record<string, PendingRailButtonEntry>>;
};

const EMPTY_PENDING: PendingRailButtons = { entries: {}, pluginTabs: {} };
export const pendingRailButtonsAtom = atom(EMPTY_PENDING);

const forClient = (pending: PendingRailButtons, client: MatrixClient | undefined) =>
  pending.client === client ? pending : EMPTY_PENDING;

type RailButtonGroup = 'entries' | 'pluginTabs';
const groupEntries = (
  pending: PendingRailButtons,
  group: RailButtonGroup
): Partial<Record<string, PendingRailButtonEntry>> => pending[group];

/**
 * The buttons this deployment puts on the rail for this account. The deployment's `sidebar` and
 * `mindroom.canvas` settings come first: a button it leaves out has no switch in Settings either.
 */
export function useOfferedRailButtons(): RailButtons {
  const config = useClientConfig();
  const { sidebar } = config;
  const localMindroom = useShowLocalMindroom();
  const communities = sidebar?.showExploreCommunity ?? true;
  return {
    direct: true,
    threads: sidebar?.showThreads ?? true,
    canvases: canvasesEnabled(config),
    usage: true,
    explore: communities,
    createSpace: communities,
    search: true,
    localMindroom,
    help: true,
  };
}

/** The buttons the rail shows: offered by the deployment and not turned off in Settings. */
export function useRailButtons(): RailButtons {
  const client = useOptionalMatrixClient();
  const offered = useOfferedRailButtons();
  const settings = useAccountSettings();
  const pending = forClient(useAtomValue(pendingRailButtonsAtom), client);
  const shown = (button: RailButton) =>
    offered[button] && (pending.entries[button]?.value ?? settings[RAIL_BUTTON_SETTING[button]]);
  return {
    direct: shown('direct'),
    threads: shown('threads'),
    canvases: shown('canvases'),
    usage: shown('usage'),
    explore: shown('explore'),
    createSpace: shown('createSpace'),
    search: shown('search'),
    localMindroom: shown('localMindroom'),
    help: shown('help'),
  };
}

export function usePluginRailTabShown(tabKey: string): boolean {
  const client = useOptionalMatrixClient();
  const settings = useAccountSettings();
  const pending = forClient(useAtomValue(pendingRailButtonsAtom), client);
  return pending.pluginTabs[tabKey]?.value ?? settings.shownPluginRailTabs.includes(tabKey);
}

/**
 * Optimistic toggle state for a configurable rail button. Shares pending overrides through
 * `pendingRailButtonsAtom` so the rail and all switches update together while `setAccountData`
 * waits for sync echo, and snaps back with `saveFailed` if the write fails.
 */
function useOptimisticRailToggle(
  group: RailButtonGroup,
  key: string,
  stored: boolean,
  patch: (next: boolean) => AccountSettingsPatch
): {
  checked: boolean;
  saveFailed: boolean;
  setChecked: (next: boolean) => void;
} {
  const client = useOptionalMatrixClient();
  const setAccountSettings = useSetAccountSettings();
  const [pending, setPending] = useAtom(pendingRailButtonsAtom);
  const [saveFailed, setSaveFailed] = useState(false);
  const localToken = useRef<symbol | undefined>(undefined);

  const checked = groupEntries(forClient(pending, client), group)[key]?.value ?? stored;

  const setChecked = (next: boolean) => {
    const token = Symbol(key);
    localToken.current = token;
    setPending((latest) => {
      const current = forClient(latest, client);
      return {
        ...current,
        client,
        [group]: { ...current[group], [key]: { value: next, token } },
      };
    });
    setSaveFailed(false);
    setAccountSettings(patch(next))
      .catch(() => {
        if (localToken.current === token) setSaveFailed(true);
      })
      .finally(() => {
        setPending((latest) => {
          const entries = groupEntries(latest, group);
          if (latest.client !== client || entries[key]?.token !== token) return latest;
          const { [key]: _cleared, ...rest } = entries;
          return { ...latest, [group]: rest };
        });
      });
  };

  return { checked, saveFailed, setChecked };
}

export function useRailButtonToggle(button: RailButton) {
  const settings = useAccountSettings();
  const setting = RAIL_BUTTON_SETTING[button];
  return useOptimisticRailToggle('entries', button, settings[setting], (next) => ({
    [setting]: next,
  }));
}

export function usePluginRailTabToggle(tabKey: string) {
  const { shownPluginRailTabs } = useAccountSettings();
  return useOptimisticRailToggle(
    'pluginTabs',
    tabKey,
    shownPluginRailTabs.includes(tabKey),
    (next) => (current) => ({
      shownPluginRailTabs: setPluginRailTabShown(current.shownPluginRailTabs, tabKey, next),
    })
  );
}
