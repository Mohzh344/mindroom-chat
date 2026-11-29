// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createClient, MatrixEvent } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { downloadCachedAttachment } from '../../event-store/cache/attachmentRepository';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { PasteInlinePreview } from './PasteInlinePreview';

vi.mock('../../event-store/cache/attachmentRepository', () => ({
  AttachmentByteLimitError: class extends Error {},
  downloadCachedAttachment: vi.fn(),
}));
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: React.ReactNode }) => children,
}));

const download = vi.mocked(downloadCachedAttachment);
const client = createClient({ baseUrl: 'https://example.org', userId: '@reader:example.org' });
const fileName = 'mindroom-paste-a3f19c.txt';
const show = (size: number, autoPreview = true) =>
  render(
    <MatrixClientProvider value={client}>
      <PasteInlinePreview
        match={{
          event: new MatrixEvent({}),
          attachment: {
            id: 'paste-a3f19c',
            chars: size,
            size,
            fileName,
            mimeType: 'text/plain',
            mxcUri: 'mxc://example.org/paste',
          },
        }}
        chars={size}
        autoPreview={autoPreview}
      />
    </MatrixClientProvider>
  );

afterEach(() => {
  cleanup();
  download.mockReset();
});

it('waits for permission to load and retries a failed preview in place', async () => {
  download.mockRejectedValueOnce(new Error('Media request failed'));
  download.mockImplementationOnce(() => new Response('Recovered demo log').blob());
  show(70000, false);
  expect(download).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Load preview' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  expect((await screen.findByText('Recovered demo log')).tagName).toBe('CODE');
  expect(download).toHaveBeenCalledTimes(2);
});

it('opens a paste larger than the inline cap in the text viewer on demand', async () => {
  download.mockImplementationOnce(() => new Response('Full demo log').blob());
  show(1_048_577);
  expect(download).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  expect(await screen.findByRole('dialog', { name: fileName })).toBeDefined();
  expect(screen.getByText('Full demo log')).toBeDefined();
});

it('bounds and wraps the collapsed excerpt even for a single long source line', async () => {
  const source = JSON.stringify(Array.from({ length: 2000 }, () => ({ status: 'ready' })));
  download.mockImplementationOnce(() => new Response(source).blob());
  const { container } = show(source.length);
  const toggle = await screen.findByRole('button', { name: 'Show all 1 line' });
  const code = container.querySelector('code');
  expect(code?.style.overflowWrap).toBe('anywhere');
  expect(code?.textContent).not.toBe(source);
  expect(code?.parentElement?.style.maxHeight).toBe('');
  fireEvent.click(toggle);
  expect(code?.textContent).toBe(source);
  expect(code?.parentElement?.style.maxHeight).toBe('18.75rem');
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
});
