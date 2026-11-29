// @vitest-environment jsdom
import parse from 'html-react-parser';
import { createClient, MatrixEvent } from 'matrix-js-sdk';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createPasteMarker,
  formatPasteMarkerAsHtml,
  parsePasteMarker,
} from '../../matrix/protocol/pasteAttachmentMarker';
import { resolveHtmlReactParserOptions } from '../../rich-text/htmlReactParserOptions';
import { PasteAttachmentsContext } from '../pasteAttachments';
import { useToolTraceMarkerParserOptions } from './HtmlBlocks';
import { getReactCustomHtmlParser, LINKIFY_OPTS } from './react-custom-html-parser';

vi.mock('../content/PasteInlinePreview', () => ({
  PasteInlinePreview: () => <div data-testid="preview" />,
}));

afterEach(cleanup);
const id = 'paste-a3f19c';
const fileName = 'mindroom-paste-a3f19c.txt';
const chars = 33727;
const marker = formatPasteMarkerAsHtml(
  parsePasteMarker(createPasteMarker({ id, chars, fileName }))!
);
const pastes = new Map([
  [
    id,
    {
      event: new MatrixEvent({}),
      attachment: {
        id,
        chars,
        fileName,
        mimeType: 'text/plain',
        mxcUri: 'mxc://example.org/paste',
      },
    },
  ],
]);

const options = getReactCustomHtmlParser(
  createClient({ baseUrl: 'https://example.org' }),
  undefined,
  {
    linkifyOpts: LINKIFY_OPTS,
  }
);

function Body({ html }: { html: string }) {
  const parser = useToolTraceMarkerParserOptions(options, { formatted_body: html });
  return <>{parse(html, resolveHtmlReactParserOptions(parser))}</>;
}

it.each([
  ['div', `<p>Before ${marker} after</p>`],
  ['ul > li', `<ul><li>Before ${marker} after</li></ul>`],
  ['ol > li > div', `<ol><li><p>Before ${marker} after</p></li></ol>`],
  ['blockquote > div', `<blockquote><p>Before ${marker} after</p></blockquote>`],
])('renders resolved pastes in %s without dropping surrounding text', (selector, html) => {
  const { container } = render(
    <PasteAttachmentsContext value={{ pastes, autoPreview: true }}>
      <Body html={html} />
    </PasteAttachmentsContext>
  );
  expect(screen.getByTestId('preview').parentElement).toBe(container.querySelector(selector));
  expect(container.querySelector('p [data-testid="preview"]')).toBeNull();
  expect(container.textContent).toContain('Before  after');
  expect(container.textContent).not.toContain('[[mindroom-paste:');
});

it('uses a compact chip for unavailable files or markers inside inline formatting', () => {
  const { container } = render(
    <Body html={`<blockquote><ul><li>Before ${marker}</li></ul></blockquote>`} />
  );
  expect(screen.getByText('Pasted text · 33.7K chars')).toBeDefined();
  expect(container.innerHTML).not.toContain(id);
  expect(container.innerHTML).not.toContain(fileName);
  render(
    <PasteAttachmentsContext value={{ pastes, autoPreview: true }}>
      <Body html={`<p><strong>${marker}</strong></p>`} />
    </PasteAttachmentsContext>
  );
  expect(screen.queryByTestId('preview')).toBeNull();
  expect(screen.getAllByText('Pasted text · 33.7K chars')).toHaveLength(2);
});
