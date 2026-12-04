// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MatrixEvent, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientPlugin, MessageBodyFormatter } from '../../../client-sdk/core';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { Clamp } from '../url-preview/UrlPreview.css';
import { UrlPreviewHolderScroll } from '../url-preview/UrlPreviewCard.css';
import { clearUrlPreviewCache } from '../url-preview/urlPreviewCache';
import { RenderMessageContent } from './RenderMessageContent';

const { format } = vi.hoisted(() => ({
  format: vi.fn<MessageBodyFormatter['format']>(
    () =>
      '<strong>Matched text</strong><a href="example-app:guide">Open guide</a>' +
      '<a href="https://generated.example/">Plugin guide</a>' +
      '<img src="mxc://example.org/example" alt="Example image" onerror="ignored">' +
      '<script>Script content</script>'
  ),
}));
vi.mock('../../plugins/pluginEntries', () => ({
  pluginEntries: [
    {
      id: 'example',
      version: '1.0.0',
      plugin: {
        messageBodyFormatters: [{ trust: 'server', format }],
        messageLinks: [
          {
            match: (url) => url.protocol === 'https:' && url.hostname === 'www.example.org',
            Component: () => null,
          },
        ],
        messageRenderers: [
          {
            trust: 'server',
            match: (event) => event.content.renderWhole === true,
            Component: () => 'Full renderer',
          },
        ],
      } satisfies ClientPlugin,
    },
  ],
}));

const ARTICLE_URL = 'https://example.org/article';
const GUIDE_URL = 'https://example.org/guide';
const MATRIX_TO_URL = 'https://matrix.to/#/!room:example.org/$event1?via=example.org';
const PLUGIN_LINK = 'www.example.org/items/7';
const PLUGIN_URL = `https://${PLUGIN_LINK}`;
const DESCRIPTION = 'A description from the homeserver';
const getUrlPreview = vi.fn(async () => ({
  'og:title': 'Example article',
  'og:description': DESCRIPTION,
}));
const client = { getUserId: () => '@reader:example.org', getUrlPreview } as unknown as MatrixClient;

const show = (
  content: Record<string, unknown> & { msgtype: string },
  plugins?: Record<string, { enabled: boolean }>
) => {
  const mEvent = new MatrixEvent({
    type: 'm.room.message',
    room_id: '!room:example.org',
    event_id: '$example',
    origin_server_ts: 42,
    sender: '@person:example.org',
    content,
  });
  const config = { messageRendering: { additionalAllowedUriSchemes: ['example-app'] }, plugins };
  return render(
    <MatrixClientProvider value={client}>
      <ClientConfigProvider value={config}>
        <RenderMessageContent
          mEvent={mEvent}
          displayName="Sender"
          msgType={content.msgtype}
          getContent={(() => content) as never}
          ts={42}
          edited
          urlPreview
          highlightRegex={/Matched/}
          htmlReactParserOptions={{}}
          linkifyOpts={{}}
        />
      </ClientConfigProvider>
    </MatrixClientProvider>
  );
};

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    }
  );
});

afterEach(() => {
  cleanup();
  clearUrlPreviewCache(client);
  vi.unstubAllGlobals();
  format.mockClear();
  getUrlPreview.mockClear();
});

describe('RenderMessageContent with a message body formatter', () => {
  it('uses core highlighting, direction, edited marker, URL previews and HTML sanitization', async () => {
    // The direction and URL are from the plain body, not the HTML the plugin supplies.
    const { container } = show({ msgtype: 'm.text', body: `مرحبا ${ARTICLE_URL}` });
    const body = container.querySelector('[data-body-direction="rtl"]');
    const highlight = body?.querySelector('strong > span');
    expect(highlight?.textContent).toBe('Matched');
    expect(body?.textContent).toContain('(edited)');
    expect(screen.getByRole('link', { name: 'Open guide' }).getAttribute('href')).toBe(
      'example-app:guide'
    );
    expect(screen.getByAltText('Example image').hasAttribute('onerror')).toBe(false);
    expect(container.querySelector('script')).toBeNull();
    expect(container.textContent).not.toContain('Script content');
    expect(await screen.findByText('Example article')).toBeDefined();
    expect(getUrlPreview).toHaveBeenCalledExactlyOnceWith(ARTICLE_URL, 42);
  });

  it('does not ask a formatter when a full message renderer takes the message', () => {
    show({ msgtype: 'm.text', body: 'Plain message', renderWhole: true });
    expect(screen.getByText('Full renderer')).toBeDefined();
    expect(format).not.toHaveBeenCalled();
  });

  it.each(['m.notice', 'm.emote'])('uses fallback HTML for %s', (msgtype) => {
    const { container } = show({ msgtype, body: 'Plain message' });
    expect(container.querySelector('strong')?.textContent).toBe('Matched text');
  });

  it('does not ask a formatter for non-text messages, even with a caption', () => {
    show({ msgtype: 'm.image', body: 'A caption', filename: 'example.png' });
    expect(screen.getByText('A caption')).toBeDefined();
    expect(format).not.toHaveBeenCalled();
  });
});

describe('homeserver previews', () => {
  it.each(['user:pass', 'user'])('does not send URL credentials (%s) to the homeserver', (info) => {
    const url = `https://${info}@example.org/dashboard`;
    show({ msgtype: 'm.text', body: url });
    show({
      msgtype: 'm.text',
      body: url,
      format: 'org.matrix.custom.html',
      formatted_body: `<a href="${url}">Dashboard</a><img src="${url}">`,
    });
    expect(getUrlPreview).not.toHaveBeenCalled();
  });

  it.each([PLUGIN_URL, PLUGIN_LINK, MATRIX_TO_URL])('skips the preview for %s', (body) => {
    const { container } = show({ msgtype: 'm.text', body });
    expect(getUrlPreview).not.toHaveBeenCalled();
    expect(container.querySelector(`.${UrlPreviewHolderScroll}`)).toBeNull();
  });

  it.each([
    { other: PLUGIN_URL, previewUrls: [ARTICLE_URL], lines: 4 },
    { other: MATRIX_TO_URL, previewUrls: [ARTICLE_URL], lines: 4 },
    { other: GUIDE_URL, previewUrls: [ARTICLE_URL, GUIDE_URL], lines: 2 },
  ] as const)(
    'sizes cards by the preview count with $other',
    async ({ other, previewUrls, lines }) => {
      show({ msgtype: 'm.text', body: `${ARTICLE_URL} ${other}` });
      await waitFor(() =>
        expect(screen.getAllByText(DESCRIPTION)).toHaveLength(previewUrls.length)
      );
      expect(getUrlPreview.mock.calls).toEqual(previewUrls.map((url) => [url, 42]));
      for (const description of screen.getAllByText(DESCRIPTION)) {
        expect(description.className).toContain(Clamp({ lines }));
      }
    }
  );

  it('requests and renders the generic preview when the link plugin is disabled', async () => {
    show({ msgtype: 'm.text', body: PLUGIN_URL }, { example: { enabled: false } });
    expect(await screen.findByRole('link', { name: 'Example article' })).toMatchObject({
      href: PLUGIN_URL,
    });
    expect(getUrlPreview).toHaveBeenCalledExactlyOnceWith(PLUGIN_URL, 42);
  });
});
