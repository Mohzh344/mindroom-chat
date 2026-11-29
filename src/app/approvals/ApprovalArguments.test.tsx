import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import en from '../i18n/locales/en.json';
import { ApprovalArguments } from './ApprovalArguments';
import { parseToolApprovalContent } from '../matrix/protocol/toolApproval';

const mocks = vi.hoisted(() => ({ download: vi.fn(), mx: {} }));
vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mocks.mx }));
vi.mock('../event-store/cache/sidecarDownload', () => ({ downloadSidecarBlob: mocks.download }));
vi.mock('./ApprovalArgumentFields.css', () => ({
  Arguments: 'Arguments',
  Fields: 'Fields',
  Key: 'Key',
  Value: 'Value',
  Literal: 'Literal',
  Clamped: 'Clamped',
  Scalar: 'Scalar',
  Code: 'Code',
  Toggle: 'Toggle',
  Count: 'Count',
}));
const approval = parseToolApprovalContent('io.mindroom.tool_approval', {
  approval_id: 'one',
  tool_name: 'invite',
  agent_name: 'assistant',
  status: 'approved',
  arguments: { preview: 'truncated' },
  arguments_truncated: true,
  full_arguments_url: 'mxc://example.org/args',
  requested_at: '2026-09-12T12:00:00Z',
  expires_at: '2026-09-12T12:30:00Z',
})!;
let renderer: ReactTestRenderer;
afterEach(() => {
  act(() => renderer?.unmount());
  mocks.download.mockReset();
});
const toggle = async (open: boolean) => {
  const button = renderer.root.find((node) => node.props['aria-expanded'] !== undefined);
  if (button.props['aria-expanded'] === open) return;
  await act(async () => {
    button.props.onClick();
  });
};
const rendered = () => JSON.stringify(renderer.toJSON());

describe('exact approval arguments', () => {
  it('loads on expansion, retries a failure, and retains the complete result after collapse', async () => {
    mocks.download
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce(new Blob([JSON.stringify({ user: 'Jamie', room: 'Project' })]));
    act(() => {
      renderer = create(<ApprovalArguments approval={approval} />);
    });
    expect(mocks.download).not.toHaveBeenCalled();
    await toggle(true);
    expect(JSON.stringify(renderer.toJSON())).toContain('Could not load complete arguments.');
    await act(async () => {
      renderer.root
        .findAll((node) => node.type === 'button' && node.children.includes('Retry'))[0]!
        .props.onClick();
    });
    expect(rendered()).toContain('Jamie');
    await toggle(false);
    await toggle(true);
    expect(mocks.download).toHaveBeenCalledTimes(2);
    expect(rendered()).toContain('Jamie');
  });
  it('does not expose another call’s loaded arguments while its attachment is pending', async () => {
    mocks.download
      .mockResolvedValueOnce(new Blob([JSON.stringify({ user: 'Jamie' })]))
      .mockImplementationOnce(() => new Promise(() => {}));
    act(() => {
      renderer = create(<ApprovalArguments approval={approval} />);
    });
    await toggle(true);
    await act(async () => {
      renderer.update(
        <ApprovalArguments
          approval={{ ...approval, argumentSource: { mxcUri: 'mxc://example.org/other' } }}
        />
      );
    });
    expect(rendered()).not.toContain('Jamie');
    expect(JSON.stringify(renderer.toJSON())).toContain('Loading complete arguments');
  });
});

it('keeps one in-flight download when the same attachment is reparsed during chat updates', async () => {
  let finish!: (blob: Blob) => void;
  mocks.download.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  act(() => {
    renderer = create(<ApprovalArguments approval={approval} />);
  });
  await toggle(true);
  await act(async () => {
    renderer.update(
      <ApprovalArguments
        approval={{ ...approval, argumentSource: { ...approval.argumentSource! } }}
      />
    );
  });
  expect(mocks.download).toHaveBeenCalledTimes(1);
  await act(async () => {
    finish(new Blob([JSON.stringify({ user: 'Jamie' })]));
  });
  expect(rendered()).toContain('Jamie');
});

it('translates a retained failure without downloading again on language changes', async () => {
  const language = createInstance();
  await language.init({
    lng: 'en',
    fallbackLng: 'en',
    resources: {
      en: { translation: en },
      de: {
        translation: {
          mindroomUi: {
            messages: {
              approvalArguments: {
                loadFailed: 'Vollständige Argumente konnten nicht geladen werden.',
              },
            },
          },
        },
      },
    },
  });
  mocks.download.mockRejectedValueOnce(new Error('Offline'));
  act(() => {
    renderer = create(
      <I18nextProvider i18n={language}>
        <ApprovalArguments approval={approval} />
      </I18nextProvider>
    );
  });
  await toggle(true);
  expect(JSON.stringify(renderer.toJSON())).toContain('Could not load complete arguments.');
  await act(async () => {
    await language.changeLanguage('de');
  });
  expect(JSON.stringify(renderer.toJSON())).toContain(
    'Vollständige Argumente konnten nicht geladen werden.'
  );
  expect(mocks.download).toHaveBeenCalledTimes(1);
});

it('previews the key filled-in arguments on one line each and reveals all in the same order', async () => {
  // Matrix canonical JSON sorts keys, so events arrive with body before to.
  const body = 'Hi Grace,\n\nHere is what changed between the releases.';
  const email = parseToolApprovalContent('io.mindroom.tool_approval', {
    approval_id: 'email',
    tool_name: 'send_email',
    agent_name: 'research',
    status: 'pending',
    arguments: { body, cc: [], subject: 'Notes', to: 'grace@example.org' },
    requested_at: '2026-09-12T12:00:00Z',
    expires_at: '2026-09-12T12:30:00Z',
  })!;
  act(() => {
    renderer = create(<ApprovalArguments approval={email} />);
  });
  const keys = () => renderer.root.findAllByType('dt').map((node) => node.children.join(''));
  expect(keys()).toEqual(['to', 'subject', 'body']);
  expect(rendered()).toContain('Hi Grace, Here is what changed between the releases.');
  expect(rendered()).toContain('Show all arguments');
  expect(rendered()).toContain('"4"');
  await toggle(true);
  // The full list keeps the preview's order, so the recipient stays above the long body.
  expect(keys()).toEqual(['to', 'cc', 'subject', 'body']);
  expect(rendered()).toContain(JSON.stringify(body).slice(1, -1));
  expect(rendered()).toContain('Hide arguments');
  expect(mocks.download).not.toHaveBeenCalled();
});

it('expands JSON objects into nested fields for non-contact tools', async () => {
  act(() => {
    renderer = create(
      <ApprovalArguments
        approval={{
          ...approval,
          arguments: { payload: '{"room":"Project"}', options: { retries: 2 } },
          argumentsTruncated: false,
          argumentSource: null,
        }}
      />
    );
  });
  await toggle(true);
  expect(renderer.root.findAllByType('dt').map((node) => node.children.join(''))).toEqual([
    'payload',
    'room',
    'options',
    'retries',
  ]);
});

it.each([false, true])(
  'uses a resolved contact name only in the preview (full: %s)',
  async (full) => {
    const target = '@mindroom_harbor:example.org';
    const args = {
      action: 'request',
      party: 'me',
      reason: 'Compare  notes.',
      rules: 'Ask before sharing.',
      target,
    };
    const reason = full ? '  {"topic": "Tuesday"}  ' : args.reason;
    act(() => {
      renderer = create(
        <ApprovalArguments
          approval={{
            ...approval,
            toolName: 'contacts_write',
            arguments: args,
            argumentLabels: { target: 'Harbor Desk' },
            argumentsTruncated: full,
            fullArguments: full ? { ...args, reason } : null,
            argumentSource: null,
          }}
        />
      );
    });
    const keys = () => renderer.root.findAllByType('dt').map((node) => node.children.join(''));
    expect(keys()).toEqual(['Contact', 'Request as', 'Reason']);
    expect(rendered()).toContain('Harbor Desk');
    expect(rendered()).not.toContain(target);
    await toggle(true);
    expect(keys().sort()).toEqual(['action', 'party', 'reason', 'rules', 'target']);
    expect(rendered()).toContain(JSON.stringify(reason));
    expect(rendered()).toContain(target);
    expect(rendered()).not.toContain('Harbor Desk');
  }
);
