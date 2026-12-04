import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { createClient, MatrixEvent, MemoryStore, Room } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { color, config } from 'folds';
import 'folds/dist/style.css';
import '@fontsource-variable/inter';
import '../../src/index.css';
import '../../src/app/i18n/i18n';
import { ClientConfigProvider } from '../../src/app/config/useClientConfig';
import { MatrixClientProvider } from '../../src/app/matrix/hooks/useMatrixClient';
import { applyThemeToDom } from '../../src/app/theme/themeBootstrap';
import { ScreenSizeProvider, useScreenSize } from '../../src/app/lib/hooks/useScreenSize';
import { useRoomMessageRenderers } from '../../src/app/timeline/message-rendering/useRoomMessageRenderers';
import { RenderMessageContent } from '../../src/app/messages/content/RenderMessageContent';
import { CollapsibleMessage } from '../../src/app/timeline/CollapsibleMessage';

const params = new URLSearchParams(window.location.search);
applyThemeToDom({ id: `${params.get('theme') ?? 'light'}-theme` });
// Unlike the app shell, this fixture has no timeline scroll container.
document.documentElement.style.overflow = 'auto';
document.body.style.overflow = 'visible';
const userId = '@fixture:example.test';
const roomId = '!previews:example.test';
const client = createClient({
  baseUrl: location.origin,
  userId,
  accessToken: 'fixture-token',
  store: new MemoryStore(),
});
const room = new Room(roomId, client, userId);
if (params.has('encrypted')) {
  room.currentState.setStateEvents([
    new MatrixEvent({
      room_id: roomId,
      type: 'm.room.encryption',
      state_key: '',
      content: { algorithm: 'm.megolm.v1.aes-sha2' },
    }),
  ]);
}
const x = 'https://x.com/fixture-naturalist/status/123';
const youtube = 'https://youtu.be/ExAmplE_0-1?t=1m30s';
const journal = 'https://journal.example/stream-guide';
const samples = [
  ['Field notes from the reserve', x],
  ['A closer look at the stream', youtube],
  ['The printed guide', journal],
  ['Two ways to explore the reserve', `${x} and ${journal}`],
  ['Trail updates', 'https://status.example/'],
  ['Reference page', 'https://bare.example/'],
  [
    'Example URLs',
    '`https://hidden-inline.example/`\n\n```\nhttps://hidden-fenced.example/\n```',
    '<p><code>https://hidden-inline.example/</code></p><pre><code>https://hidden-fenced.example/\n</code></pre>',
  ],
  [
    'Inline code from the toolbar',
    'https://hidden-toolbar.example/',
    '<code>https://hidden-toolbar.example/</code>',
  ],
] as const;
const wrapTextBody = (body: ReactNode) => <CollapsibleMessage>{body}</CollapsibleMessage>;

function Fixture() {
  const screen = useScreenSize();
  const renderers = useRoomMessageRenderers({
    client,
    roomId,
    urlPreview: true,
    encUrlPreview: false,
    mediaAutoLoad: true,
  })(room);
  return (
    <ScreenSizeProvider value={screen}>
      <main
        style={{
          padding: config.space.S400,
          minHeight: '100vh',
          flex: 'none',
          background: color.Surface.Container,
          color: color.Surface.OnContainer,
          display: 'grid',
          gap: config.space.S500,
          alignContent: 'start',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 25rem), 30rem))',
        }}
      >
        {samples.map(([label, body, html]) => {
          const folded = params.has('folded') && body === youtube;
          const event = new MatrixEvent({
            room_id: roomId,
            type: 'm.room.message',
            sender: userId,
            content: {
              msgtype: 'm.text',
              body: folded ? `${'Field notes.\n'.repeat(24)}${body}` : body,
              ...(html && { format: 'org.matrix.custom.html', formatted_body: html }),
            },
          });
          return (
            <section key={label} aria-label={label} style={{ minInlineSize: 0 }}>
              <h2 style={{ marginBlockEnd: config.space.S100 }}>{label}</h2>
              <RenderMessageContent
                mEvent={event}
                displayName="Fixture"
                msgType="m.text"
                ts={1}
                roomId={roomId}
                getContent={<T,>() => event.getContent() as T}
                wrapTextBody={folded ? wrapTextBody : undefined}
                urlPreview={renderers.showUrlPreview}
                htmlReactParserOptions={renderers.htmlReactParserOptions}
                linkifyOpts={renderers.linkifyOpts}
              />
            </section>
          );
        })}
      </main>
    </ScreenSizeProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <ClientConfigProvider value={{}}>
    <MemoryRouter>
      <MatrixClientProvider value={client}>
        <Fixture />
      </MatrixClientProvider>
    </MemoryRouter>
  </ClientConfigProvider>
);
