// @vitest-environment jsdom
import React from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { ClientConfigProvider } from '../config/useClientConfig';
import {
  clearComputerServicePreferenceStore,
  getComputerServicePreferenceAtom,
  loadComputerServicePreference,
} from './computerServiceSettings';
import { ComputerSettings } from './ComputerSettings';

const ALICE = '@alice:one.example';
const BOB = '@bob:two.example';

const discovery = vi.hoisted(() => ({ urls: [] as string[] }));
vi.mock('./useAgentServers', () => ({
  useOpenIdBindingState: () => 'bound',
  useAgentServerUrls: () => discovery.urls,
}));
vi.mock('folds', () => ({
  Box: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Text: ({ children, role }: { children?: React.ReactNode; role?: string }) => (
    <span role={role}>{children}</span>
  ),
  Button: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) => (
    <button onClick={onClick}>{children}</button>
  ),
  Input: ({
    size: _size,
    variant: _variant,
    ...props
  }: Omit<React.ComponentProps<'input'>, 'size'> & { size?: string; variant?: string }) => (
    <input {...props} />
  ),
  color: { Critical: { Main: 'red' } },
}));
vi.mock('../ui/SequenceCard', () => ({
  SequenceCard: ({ children }: { children?: React.ReactNode }) => <section>{children}</section>,
}));
vi.mock('../ui/SettingTile', () => ({
  SettingTile: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});

let renderer: ReactTestRenderer;
let store: ReturnType<typeof createStore>;
const button = (label: string) =>
  renderer.root
    .findAllByType('button')
    .find((node) => node.findByType('span').children.join('') === label)!;
const input = () => renderer.root.findByType('input');
const message = (role: string) =>
  renderer.root.findAllByType('span').find((node) => node.props.role === role)!;
const edit = (value: string) => act(() => input().props.onChange({ currentTarget: { value } }));
const click = (label: string) => act(() => button(label).props.onClick());

beforeEach(() => {
  localStorage.clear();
  clearComputerServicePreferenceStore(ALICE);
  clearComputerServicePreferenceStore(BOB);
  store = createStore();
  discovery.urls = [];
});
afterEach(() => {
  act(() => renderer?.unmount());
  vi.restoreAllMocks();
});
const render = (deploymentUrl = '', userId = ALICE) =>
  act(() => {
    renderer = create(
      <Provider store={store}>
        <MatrixClientProvider value={{ getUserId: () => userId } as MatrixClient}>
          <ClientConfigProvider value={{ mindroom: { computers: { apiUrl: deploymentUrl } } }}>
            <ComputerSettings />
          </ClientConfigProvider>
        </MatrixClientProvider>
      </Provider>
    );
  });

describe('computer service settings', () => {
  it('starts unconfigured without a suggested server or deployment preset', () => {
    render();
    expect(input().props.value).toBe('');
    expect(input().props.placeholder).toBeUndefined();
    expect(loadComputerServicePreference(ALICE)).toBeNull();
    expect(
      renderer.root.findAllByType('button').map((node) => node.findByType('span').children.join(''))
    ).toEqual(['Save computer service', 'Use app default']);
  });

  it('shows the server found from the agents while the setting follows the default', () => {
    discovery.urls = ['http://localhost:8765'];
    render();
    expect(input().props.value).toBe('');
    expect(input().props.placeholder).toBe('http://localhost:8765');
    act(() => renderer.unmount());
    render('https://computer.example.org');
    expect(input().props.placeholder).toBeUndefined();
  });

  it('shows a service saved elsewhere, such as the Server in use tile', () => {
    discovery.urls = ['http://localhost:8765'];
    render();
    act(() => {
      store.set(getComputerServicePreferenceAtom(ALICE), 'https://custom.example');
    });
    expect(input().props.value).toBe('https://custom.example');
    expect(input().props.placeholder).toBeUndefined();
  });

  it('keeps a service the user previously saved', () => {
    act(() => {
      store.set(getComputerServicePreferenceAtom(ALICE), 'https://custom.example');
    });
    render();
    expect(input().props.value).toBe('https://custom.example');
    expect(loadComputerServicePreference(ALICE)).toBe('https://custom.example');
  });

  it('explains LAN HTTP before Save, persists it, and clears the notice for HTTPS', async () => {
    render();
    await edit('http://192.168.1.50:8765/');
    expect(message('note').children).toEqual([
      'HTTP does not encrypt your sign-in or computer traffic. Use it only on a trusted local network.',
    ]);
    expect(loadComputerServicePreference(ALICE)).toBeNull();
    await click('Save computer service');
    expect(loadComputerServicePreference(ALICE)).toBe('http://192.168.1.50:8765');
    expect(input().props.value).toBe('http://192.168.1.50:8765');
    expect(message('note')).toBeDefined();
    await edit('https://custom.example');
    expect(message('note')).toBeUndefined();
  });

  it('requires Save for an entered service, persists it, and keeps confirmation visible', async () => {
    render();
    await edit('https://custom.example');
    expect(input().props.value).toBe('https://custom.example');
    expect(loadComputerServicePreference(ALICE)).toBeNull();
    await click('Save computer service');
    expect(loadComputerServicePreference(ALICE)).toBe('https://custom.example');
    expect(message('status').children).toEqual(['Computer service saved.']);
  });

  it('validates custom origins without changing the current service', async () => {
    render('https://deployment.example');
    await edit('https://user:secret@example.org/path');
    await click('Save computer service');
    expect(message('alert')).toBeDefined();
    expect(store.get(getComputerServicePreferenceAtom(ALICE))).toBeNull();
    expect(loadComputerServicePreference(ALICE)).toBeNull();
  });

  it('sets, disables, and resets the service independently for each account', async () => {
    store.set(getComputerServicePreferenceAtom(BOB), 'https://two.example');
    render('https://deployment.example');
    await edit('https://custom.example/');
    await click('Save computer service');
    expect(input().props.value).toBe('https://custom.example');
    await edit('');
    await click('Save computer service');
    expect(store.get(getComputerServicePreferenceAtom(ALICE))).toBe('');
    await click('Use app default');
    expect(input().props.value).toBe('https://deployment.example');
    expect(store.get(getComputerServicePreferenceAtom(ALICE))).toBeNull();
    await edit('https://unsaved.example');
    await click('Use app default');
    expect(input().props.value).toBe('https://deployment.example');

    act(() => renderer.unmount());
    render('', BOB);
    expect(input().props.value).toBe('https://two.example');
    expect(loadComputerServicePreference(BOB)).toBe('https://two.example');
  });

  it('reports failed persistence without activating the entered service', async () => {
    render();
    await edit('https://custom.example');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    await click('Save computer service');
    expect(message('alert').children).toEqual([
      'Could not save the computer service on this device.',
    ]);
    expect(store.get(getComputerServicePreferenceAtom(ALICE))).toBeNull();
  });
});
