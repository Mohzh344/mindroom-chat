import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClientConfig } from '../config/useClientConfig';
import type { MessageBodyFormatter } from '../../client-sdk/core';
import type { PluginEvent } from './messageRenderers';
import type { RegisteredPlugin } from './registry';
import { formatMessageBody } from './messageBodyFormatters';

const registry = vi.hoisted(
  (): Pick<RegisteredPlugin, 'id' | 'tag' | 'messageBodyFormatters'>[] => []
);
vi.mock('./registry', () => ({ registeredPlugins: registry }));

const VIEWER = '@reader:example.org';
const AGENT = '@mindroom_helper:example.org';
const PERSON = '@person:example.org';
const HTML = '<b>Example</b>';

const add = (id: string, ...messageBodyFormatters: MessageBodyFormatter[]) =>
  registry.push({ id, tag: `${id}@1.0.0`, messageBodyFormatters });
const message = (sender = AGENT, content: PluginEvent['content'] = { body: 'Example' }) => ({
  sender,
  content,
});

afterEach(() => {
  registry.length = 0;
  vi.restoreAllMocks();
});

describe('formatMessageBody', () => {
  it('takes the first non-empty result in build and list order, skipping disabled plugins', () => {
    const off = vi.fn(() => '<i>Off</i>');
    const chosen = vi.fn(() => HTML);
    const later = vi.fn(() => '<i>Later</i>');
    add('off', { format: off });
    add(
      'first',
      { format: () => undefined },
      { format: () => '' },
      { format: chosen },
      { format: later }
    );
    add('second', { format: later });
    const config = { plugins: { off: { enabled: false } } } as unknown as ClientConfig;
    const event = message();
    expect(formatMessageBody(config, event, VIEWER)).toBe(HTML);
    expect(chosen).toHaveBeenCalledWith(event);
    expect(off).not.toHaveBeenCalled();
    expect(later).not.toHaveBeenCalled();
  });

  it.each([undefined, 'unknown' as MessageBodyFormatter['trust']])(
    'only asks about local agents with trust %s',
    (trust) => {
      const format = vi.fn(() => HTML);
      add('example', { format, trust });
      expect(formatMessageBody(undefined, message(PERSON), VIEWER)).toBeUndefined();
      expect(
        formatMessageBody(undefined, message('@mindroom_helper:example.net'), VIEWER)
      ).toBeUndefined();
      expect(format).not.toHaveBeenCalled();
      expect(formatMessageBody(undefined, message(), VIEWER)).toBe(HTML);
    }
  );

  it("accepts local non-agents with trust 'server', but not remote senders or empty servers", () => {
    const format = vi.fn(() => HTML);
    add('example', { format, trust: 'server' });
    expect(formatMessageBody(undefined, message('@person:example.net'), VIEWER)).toBeUndefined();
    expect(formatMessageBody(undefined, message('@person:'), '@reader:')).toBeUndefined();
    expect(format).not.toHaveBeenCalled();
    expect(formatMessageBody(undefined, message(PERSON), VIEWER)).toBe(HTML);
  });

  it('skips without a viewer, event, or non-empty body, or when Matrix HTML is present', () => {
    const format = vi.fn(() => HTML);
    add('example', { format });
    expect(formatMessageBody(undefined, undefined, VIEWER)).toBeUndefined();
    expect(formatMessageBody(undefined, message(), undefined)).toBeUndefined();
    for (const content of [
      {},
      { body: '' },
      { body: 42 },
      { body: 'Example', format: 'org.matrix.custom.html', formatted_body: '<i>Matrix HTML</i>' },
    ]) {
      expect(formatMessageBody(undefined, message(AGENT, content), VIEWER)).toBeUndefined();
    }
    expect(format).not.toHaveBeenCalled();
  });

  it.each([
    { format: 'org.matrix.custom.html', formatted_body: '' },
    { format: 'org.matrix.custom.html', formatted_body: 42 },
    { format: 'example.other', formatted_body: '<i>Other format</i>' },
  ])('offers a fallback for %j', (fields) => {
    add('example', { format: () => HTML });
    expect(
      formatMessageBody(undefined, message(AGENT, { body: 'Example', ...fields }), VIEWER)
    ).toBe(HTML);
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('Example failure');
      },
    ],
    ['returns a non-string', () => 42 as unknown as string],
  ] as const)('logs once per plugin and falls through when a formatter %s', (kind, format) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const id = kind === 'throws' ? 'throws' : 'wrong-type';
    add(id, { format });
    expect(formatMessageBody(undefined, message(), VIEWER)).toBeUndefined();
    add('next', { format: () => HTML });
    expect(formatMessageBody(undefined, message(), VIEWER)).toBe(HTML);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0]?.[0]).toBe(
      `[plugin ${id}@1.0.0] a message body formatter failed; core renders it`
    );
  });
});
