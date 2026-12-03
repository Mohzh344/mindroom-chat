import { type ComponentType, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { ClientConfig } from '../config/useClientConfig';
import { isRecord } from '../lib/isRecord';
import { isPluginEnabled } from './pluginDeploymentConfig';
import { pluginNamespace } from './pluginTranslations';
import type { RegisteredPlugin } from './registry';

export type PluginRailTabState = {
  /** Whether the tab shows while its page is not active (defaults to true). Stays visible while active. */
  visible?: boolean;
  /** Shows an activity indicator dot on the rail button. */
  dot?: boolean;
};

export type PluginRailTab = {
  /** Unique among its plugin's rail tabs (non-empty string without surrounding whitespace). */
  id: string;
  /** Path under `/p/<pluginId>/` opened on click and matched for active state (defaults to `''`). */
  path?: string;
  /** Translation key in the plugin's strings (`translations`), or fallback text for the tooltip and aria-label. */
  label: string;
  /** Translation key in `translations`, or fallback text for the switch in Settings > Sidebar. */
  description?: string;
  /** Icon component rendered inside the rail button. */
  icon: ComponentType<{ active: boolean }>;
  /** Optional hook returning visibility and dot state; runs inside an error boundary for this tab. */
  useState?: () => PluginRailTabState;
};

/** Whether a plugin's contribution is a rail tab; the build does not type-check plugins. */
export const isPluginRailTab = (value: unknown): value is PluginRailTab =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  value.id !== '' &&
  value.id === value.id.trim() &&
  typeof value.label === 'string' &&
  (value.description === undefined || typeof value.description === 'string') &&
  (typeof value.icon === 'function' || (isRecord(value.icon) && '$$typeof' in value.icon)) &&
  (value.path === undefined || typeof value.path === 'string') &&
  (value.useState === undefined || typeof value.useState === 'function');

/** A tab from an enabled plugin, with its resolved path and text in the app's language. */
export type RegisteredRailTab = Omit<PluginRailTab, 'id' | 'path'> & {
  key: string;
  pluginId: string;
  tag: string;
  path: string;
};

export const usePluginRailTabs = (
  plugins: readonly RegisteredPlugin[],
  config: ClientConfig | undefined
): RegisteredRailTab[] => {
  const enabled = useMemo(
    () =>
      plugins.filter((plugin) => plugin.railTabs.length > 0 && isPluginEnabled(config, plugin.id)),
    [config, plugins]
  );
  // A new `t` with each change of language and each plugin's strings that arrive.
  const { t, i18n } = useTranslation(enabled.map(({ id }) => pluginNamespace(id)) as never);
  return useMemo(() => {
    const translate = t as unknown as (key: string, options: never) => unknown;
    return enabled.flatMap(({ id, tag, railTabs }) => {
      const options = { ns: pluginNamespace(id), nsSeparator: false, returnObjects: true } as never;
      // Look up the key first so fallback text is not evaluated as an i18next template.
      const resolveText = (key: string): string => {
        const text = i18n.exists(key, options) && translate(key, options);
        return typeof text === 'string' ? text : key;
      };
      return railTabs.map((tab) => ({
        key: `${id}/${tab.id}`,
        pluginId: id,
        tag,
        path: tab.path ?? '',
        label: resolveText(tab.label),
        description: tab.description === undefined ? undefined : resolveText(tab.description),
        icon: tab.icon,
        useState: tab.useState,
      }));
    });
  }, [enabled, i18n, t]);
};
