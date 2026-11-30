import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { MatrixEvent, type IContent, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { ScrollableTable } from '../../rich-text/ScrollableTable';
import { getReactCustomHtmlParser, LINKIFY_OPTS } from '../html/react-custom-html-parser';
import { RenderMessageContent } from './RenderMessageContent';

const VIEWER = '@reader:example.org';
const AGENT = '@mindroom_helper:example.org';
const PERSON = '@person:example.org';

// A finished agent reply whose edit carries only the Markdown body, as MindRoom sometimes sends.
const BODY = [
  '🔧 `run_shell_command` [1]',
  '',
  '**Summary**',
  '',
  '- first point',
  '- second point',
].join('\n');

const plainBodyContent = (): IContent => ({
  msgtype: 'm.text',
  body: BODY,
  'io.mindroom.stream_status': 'completed',
});

const TABLE_BODY = '| Fruit | Crates |\n| --- | --- |\n| Pear | 2 |';
const tableReply = { ...plainBodyContent(), msgtype: 'm.text', body: TABLE_BODY };
const tablePreview = {
  ...tableReply,
  msgtype: 'm.file',
  url: 'mxc://example.org/fruit-inventory',
  'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
};

describe('RenderMessageContent with a plain body', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
  });

  const render = (sender: string, content = plainBodyContent()) => {
    const mEvent = new MatrixEvent({
      type: 'm.room.message',
      room_id: '!room:example.org',
      event_id: '$reply',
      sender,
      origin_server_ts: 1,
      content,
    });
    const mx = { getUserId: () => VIEWER } as unknown as MatrixClient;
    act(() => {
      renderer = create(
        <MatrixClientProvider value={mx}>
          <ClientConfigProvider value={{}}>
            <RenderMessageContent
              mEvent={mEvent}
              displayName="Helper"
              msgType={content.msgtype ?? 'm.text'}
              ts={1}
              getContent={(() => content) as never}
              urlPreview={false}
              hydrateLongText={false}
              htmlReactParserOptions={getReactCustomHtmlParser(mx, mEvent.getRoomId(), {
                linkifyOpts: LINKIFY_OPTS,
              })}
              linkifyOpts={LINKIFY_OPTS}
            />
          </ClientConfigProvider>
        </MatrixClientProvider>
      );
    });
    return renderer!.root;
  };

  it("renders a MindRoom agent's Markdown body without formatted_body as Markdown", () => {
    const root = render(AGENT);

    expect(root.findAllByType('strong')).toHaveLength(1);
    expect(root.findAllByType('li')).toHaveLength(2);
    const rendered = JSON.stringify(renderer!.toJSON());
    expect(rendered).toContain('Summary');
    expect(rendered).not.toContain('**Summary**');
  });

  it("keeps a person's plain body as plain text", () => {
    const root = render(PERSON);

    expect(root.findAllByType('strong')).toHaveLength(0);
    expect(JSON.stringify(renderer!.toJSON())).toContain('**Summary**');
  });

  const tableCases = [
    ['body-only reply', tableReply],
    ['long_text preview', tablePreview],
  ] as const;

  it.each(tableCases)("wraps the agent's %s table in ScrollableTable", (_name, content) => {
    const table = render(AGENT, content).findByType(ScrollableTable).findByType('table');

    expect(table.findByType('thead').findAllByType('th')).toHaveLength(2);
    expect(table.findByType('tbody').findAllByType('td')).toHaveLength(2);
  });

  it.each(tableCases)("keeps a person's %s table literal", (_name, content) => {
    expect(render(PERSON, content).findAllByType('table')).toHaveLength(0);
    expect(JSON.stringify(renderer!.toJSON())).toContain('| Fruit | Crates |');
  });
});
