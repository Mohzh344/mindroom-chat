// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { memo } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClientConfig } from '../config/useClientConfig';
import i18n from '../i18n/i18n';
import { isPluginRailTab, usePluginRailTabs } from './railTabs';
import { registeredPlugins } from './registry';

vi.mock('./pluginEntries', () => {
  const tab = { id: 'reviews', label: 'tab', description: 'description', icon: () => null };
  return {
    pluginEntries: [
      {
        id: 'example',
        version: '1.0.0',
        plugin: {
          railTabs: [
            tab,
            {
              ...tab,
              id: 'builds',
              path: 'builds',
              label: '$t(tab)',
              description: '$t(description)',
            },
          ],
          translations: {
            en: { tab: 'Reviews', description: 'Review requests' },
            load: async (language: string) =>
              language === 'de' ? { tab: 'Prüfungen', description: 'Prüfungsanfragen' } : undefined,
          },
        },
      },
      { id: 'off', version: '1.0.0', plugin: { railTabs: [tab] } },
      { id: 'empty', version: '1.0.0', plugin: {} },
    ],
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('plugin rail tab contributions', () => {
  it('accepts an icon component and validates the fields of unchecked entries', () => {
    const tab = { id: 'tab', label: 'Tab', icon: () => null };
    expect(isPluginRailTab(tab)).toBe(true);
    expect(
      isPluginRailTab({ ...tab, icon: memo(tab.icon), path: 'items', useState: () => ({}) })
    ).toBe(true);
    for (const value of [
      null,
      [],
      { ...tab, id: '' },
      { ...tab, id: '   ' },
      { ...tab, id: ' tab' },
      { ...tab, id: 'tab ' },
      { ...tab, label: 1 },
      { ...tab, description: 1 },
      { ...tab, icon: 'x' },
      { ...tab, icon: {} },
      { ...tab, path: 1 },
      { ...tab, useState: true },
    ]) {
      expect(isPluginRailTab(value)).toBe(false);
    }
  });

  it('translates enabled tabs in build order and leaves literal labels and descriptions untouched', async () => {
    vi.stubGlobal('fetch', async () => Response.json({}));
    await i18n.changeLanguage('en');
    const config = { plugins: { off: { enabled: false } } } as ClientConfig;
    const { result } = renderHook(() => usePluginRailTabs(registeredPlugins, config));
    expect(
      result.current.map(({ key, tag, pluginId, label, path, description }) => [
        key,
        tag,
        pluginId,
        label,
        path,
        description,
      ])
    ).toEqual([
      ['example/reviews', 'example@1.0.0', 'example', 'Reviews', '', 'Review requests'],
      ['example/builds', 'example@1.0.0', 'example', '$t(tab)', 'builds', '$t(description)'],
    ]);
    await act(() => i18n.changeLanguage('de'));
    expect(result.current.map(({ label }) => label)).toEqual(['Prüfungen', '$t(tab)']);
    expect(result.current.map(({ description }) => description)).toEqual([
      'Prüfungsanfragen',
      '$t(description)',
    ]);
  });
});
