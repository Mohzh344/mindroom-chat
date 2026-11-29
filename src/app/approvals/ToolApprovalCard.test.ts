/* eslint-disable react/prop-types */
import React, { type JSX } from 'react';
import { act, create, ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolApprovalCard } from './ToolApprovalCard';
import { ThreadApprovals } from './ThreadApprovalProvider';
import {
  MINDROOM_TOOL_APPROVAL_RESPONSE_EVENT,
  ToolApprovalData,
} from '../matrix/protocol/toolApproval';

const sendEventMock = vi.fn();
vi.mock('../ui/page/PageScroll', () => ({
  PageScroll: ({ header, children }: { header?: React.ReactNode; children?: React.ReactNode }) =>
    React.createElement('div', null, header, children),
}));
vi.mock('./ThreadApprovals.css', () => ({
  ReceiptHeader: 'ReceiptHeader',
  ReceiptLabel: 'ReceiptLabel',
  ReceiptMeta: 'ReceiptMeta',
  ReceiptChevron: 'ReceiptChevron',
  Receipt: 'Receipt',
  ReceiptBody: 'ReceiptBody',
  ReceiptTool: 'ReceiptTool',
  Actions: 'Actions',
  Stack: 'Stack',
  Section: 'Section',
  SectionHeader: 'SectionHeader',
  SectionIcon: 'SectionIcon',
  SectionTitle: 'SectionTitle',
  SectionCount: 'SectionCount',
  SectionMeta: 'SectionMeta',
  StatusChip: 'StatusChip',
  StatusChipAttention: 'StatusChipAttention',
  StatusChipDone: 'StatusChipDone',
  Durations: 'Durations',
  DurationRow: 'DurationRow',
  Segmented: 'Segmented',
  Segment: 'Segment',
  SingleCall: 'SingleCall',
  CallsToggle: 'CallsToggle',
  DenyRow: 'DenyRow',
  SectionBody: 'SectionBody',
  SectionTool: 'SectionTool',
  BarTitle: 'BarTitle',
  DialogHeading: 'DialogHeading',
  BarDetail: 'BarDetail',
}));
let threadApprovals: ThreadApprovals | undefined;
vi.mock('./ThreadApprovalProvider', () => ({ useThreadApprovals: () => threadApprovals }));
vi.mock('../matrix/hooks/useMediaAuthentication', () => ({ useMediaAuthentication: () => false }));
let currentUserId = '@alice:example.org';

vi.mock('folds', () => ({
  Box: ({
    as: Tag = 'div',
    children,
    ...props
  }: {
    as?: keyof JSX.IntrinsicElements;
    children?: React.ReactNode;
    [key: string]: unknown;
  }) => React.createElement(Tag, props, children),
  Button: ({
    children,
    onClick,
    ref,
    ...props
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    [key: string]: unknown;
    ref?: React.Ref<HTMLButtonElement>;
  }) =>
    React.createElement(
      'button',
      { ...props, onClick, ref, type: props.type ?? 'button' },
      children
    ),
  Icon: ({ src }: { src?: string }) => React.createElement('span', null, src ?? 'icon'),
  Icons: {
    Check: 'Check',
    CheckTwice: 'CheckTwice',
    ChevronBottom: 'ChevronBottom',
    ChevronTop: 'ChevronTop',
    Code: 'Code',
    Cross: 'Cross',
    Warning: 'Warning',
  },
  Input: ({
    onChange,
    ref,
    ...props
  }: {
    onChange?: (event: React.ChangeEvent<HTMLInputElement>) => void;
    [key: string]: unknown;
    ref?: React.Ref<HTMLInputElement>;
  }) => React.createElement('input', { ...props, onChange, ref }),
  Spinner: () => React.createElement('span', null, 'spinner'),
  Text: ({ as: Tag = 'span', children, ...props }: any) =>
    React.createElement(Tag, props, children),
}));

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

vi.mock('./ToolApprovalCard.css.ts', () => ({
  Card: 'Card',
  MetaDot: 'MetaDot',
  Scope: 'Scope',
}));

vi.mock('../i18n/useRelativeTime', () => ({
  useRelativeTime: (ts?: number) => (typeof ts === 'number' ? `relative-${ts}` : ''),
}));

const matrixClientMock = {
  getUserId: () => currentUserId,
  sendEvent: (...args: unknown[]) => sendEventMock(...args),
};
vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => matrixClientMock }));

const pendingApproval = {
  approvalId: 'approval-1',
  toolName: 'web_search',
  toolCallId: 'approval-1',
  arguments: { query: 'release date' },
  agentName: 'research',
  requesterId: '@alice:example.org',
  approverUserId: null,
  approvable: true,
  status: 'pending',
  requestedAt: '2026-04-10T12:00:00Z',
  expiresAt: '2999-04-17T12:00:00Z',
  threadId: '$thread-root',
  resolvedAt: null,
  resolvedBy: null,
  resolutionReason: null,
  autoApproveOptions: [],
  autoApproval: null,
  scope: null,
  provenance: null,
  responseEventId: null,
  jobId: null,
  replyToEventId: null,
  argumentsTruncated: false,
  fullArguments: null,
  argumentSource: null,
} as unknown as ToolApprovalData;

const timedPendingApproval: ToolApprovalData = {
  ...pendingApproval,
  approverUserId: '@alice:example.org',
  autoApproveOptions: [300, 600, 1800],
};

const approvalContext: {
  roomId: string;
  eventId: string;
  threadId: string;
  readOnly?: boolean;
} = {
  roomId: '!room:example.org',
  eventId: '$approval',
  threadId: '$thread-root',
};

// Inside act, the card's mount effects run before a test clicks it. After a bare create() React's
// scheduler ran them in a later task, and on a busy machine the click came first.
const renderCard = (
  approval: ToolApprovalData = pendingApproval,
  props: Partial<typeof approvalContext> = {}
) => {
  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(
      React.createElement(ToolApprovalCard, {
        approval,
        ...approvalContext,
        ...props,
      })
    );
  });
  return renderer;
};

const getNodeText = (value: ReactTestInstance | string): string => {
  if (typeof value === 'string') return value;
  return value.children.map(getNodeText).join('');
};

// Matches a button by its visible text or its accessible name, as a screen reader would.
const findButtonByText = (root: ReactTestInstance, label: string): ReactTestInstance =>
  root.findAllByType('button').find((node) => {
    const text = getNodeText(node);
    return text.includes(label) || node.props['aria-label'] === label;
  }) as ReactTestInstance;

const getReactNodeText = (node: React.ReactNode): string => {
  if (typeof node === 'string' || typeof node === 'number') return `${node}`;
  if (Array.isArray(node)) return node.map((child) => getReactNodeText(child)).join('');
  if (!React.isValidElement(node)) return '';

  return getReactNodeText((node.props as { children?: React.ReactNode }).children);
};

const createDeferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });

  return { promise, resolve };
};

describe('ToolApprovalCard', () => {
  beforeEach(() => {
    sendEventMock.mockReset();
    currentUserId = '@alice:example.org';
    threadApprovals = undefined;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not restore stale standalone controls when the thread removes a record', () => {
    threadApprovals = {
      roomId: approvalContext.roomId,
      threadId: approvalContext.threadId,
      records: [
        {
          eventId: approvalContext.eventId,
          sender: '@router:example.org',
          wireStatus: 'approved',
          approval: { ...pendingApproval, status: 'approved' },
        },
      ],
      now: Date.now(),
      pendingEventIds: new Set(),
      loading: false,
      refresh: vi.fn(),
      ingestTimeline: vi.fn(),
      actions: new Map(),
      submit: vi.fn(),
    };
    const renderer = renderCard();
    expect(getNodeText(renderer.root)).toContain('Approved');
    threadApprovals = { ...threadApprovals, records: [] };
    act(() =>
      renderer.update(
        React.createElement(ToolApprovalCard, {
          approval: pendingApproval,
          ...approvalContext,
        })
      )
    );
    expect(renderer.toJSON()).toBeNull();
    expect(sendEventMock).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it.each([
    { roomId: '!another:example.org', threadId: approvalContext.threadId },
    { roomId: approvalContext.roomId, threadId: '$another-thread' },
  ])('keeps cards outside the active scope standalone: %j', (scope) => {
    threadApprovals = {
      ...scope,
      records: [],
      now: Date.now(),
      pendingEventIds: new Set(),
      loading: false,
      refresh: vi.fn(),
      ingestTimeline: vi.fn(),
      actions: new Map(),
      submit: vi.fn(),
    };
    const renderer = renderCard();
    expect(findButtonByText(renderer.root, 'Approve').props.disabled).toBe(false);
    renderer.unmount();
  });

  it('renders an already-expired pending approval in the live timestamp format without actions', () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-04-26T02:46:30Z');

    const renderer = renderCard({
      ...pendingApproval,
      expiresAt: '2026-04-26T02:46:29.899252+00:00',
    });
    const text = getNodeText(renderer.root);
    const buttonLabels = renderer.root.findAllByType('button').map((node) => getNodeText(node));

    expect(text).toContain('Approval expired');
    expect(buttonLabels.some((label) => label.includes('Approve'))).toBe(false);
    expect(buttonLabels.some((label) => label.includes('Deny'))).toBe(false);

    renderer.unmount();
  });

  it('keeps a future pending approval in the live timestamp format actionable', () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-04-26T02:46:29Z');

    const renderer = renderCard({
      ...pendingApproval,
      expiresAt: '2026-04-26T02:46:29.899252+00:00',
    });
    const text = getNodeText(renderer.root);

    expect(text).toContain('Waiting for');
    expect(findButtonByText(renderer.root, 'Approve')).toBeDefined();
    expect(findButtonByText(renderer.root, 'Deny')).toBeDefined();

    renderer.unmount();
  });

  it('expires a mounted pending approval when its deadline passes', () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-04-17T11:59:59Z');

    let renderer!: ReturnType<typeof renderCard>;
    act(() => {
      renderer = renderCard({
        ...pendingApproval,
        expiresAt: '2026-04-17T12:00:00Z',
      });
    });

    expect(getNodeText(renderer.root)).toContain('Waiting for');

    act(() => {
      vi.advanceTimersByTime(1000);
    });

    const text = getNodeText(renderer.root);
    const buttonLabels = renderer.root.findAllByType('button').map((node) => getNodeText(node));

    expect(text).toContain('Approval expired');
    expect(buttonLabels.some((label) => label.includes('Approve'))).toBe(false);
    expect(buttonLabels.some((label) => label.includes('Deny'))).toBe(false);

    renderer.unmount();
  });

  it.each([
    ['approved', 'Approved by ops'],
    ['denied', 'Denied by ops'],
  ] as const)('keeps the terminal %s server state authoritative', (status, expectedText) => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-04-17T12:00:00Z');

    const renderer = renderCard({
      ...pendingApproval,
      status,
      expiresAt: '2026-04-17T11:00:00Z',
      resolvedAt: '2026-04-17T11:30:00Z',
      resolvedBy: '@ops:example.org',
    });
    const text = getNodeText(renderer.root);

    expect(text).toContain(expectedText);
    expect(text).not.toContain('Approval expired');

    renderer.unmount();
  });

  it('does not revoke when a captured action is clicked at the fixed grant deadline', () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-04-10T12:04:59Z');
    let renderer!: ReturnType<typeof renderCard>;
    act(() => {
      renderer = renderCard({
        ...timedPendingApproval,
        status: 'approved',
        resolvedAt: '2026-04-10T12:01:00Z',
        resolvedBy: '@alice:example.org',
        autoApproval: {
          grantId: 'grant-1',
          expiresAt: '2026-04-10T12:05:00Z',
          revokedAt: null,
        },
      });
    });
    const revokeClick = findButtonByText(renderer.root, 'Stop auto-approval').props.onClick;

    vi.setSystemTime('2026-04-10T12:05:00Z');
    act(() => {
      revokeClick();
    });

    expect(sendEventMock).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it('updates a mounted active grant at its fixed deadline', () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-04-10T12:04:59Z');
    let renderer!: ReturnType<typeof renderCard>;
    act(() => {
      renderer = renderCard({
        ...timedPendingApproval,
        status: 'approved',
        resolvedAt: '2026-04-10T12:01:00Z',
        resolvedBy: '@alice:example.org',
        autoApproval: {
          grantId: 'grant-1',
          expiresAt: '2026-04-10T12:05:00Z',
          revokedAt: null,
        },
      });
    });

    expect(getNodeText(renderer.root)).toContain('Auto-approval active');
    expect(findButtonByText(renderer.root, 'Stop auto-approval')).toBeDefined();

    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(getNodeText(renderer.root)).toContain('Auto-approval expired');
    expect(getNodeText(renderer.root)).not.toContain('Stop auto-approval');

    renderer.unmount();
  });

  it.each(['submitted', 'failed'] as const)(
    'clears a %s revocation when the grant expires without an edit',
    async (outcome) => {
      vi.useFakeTimers();
      vi.setSystemTime('2026-04-10T12:04:15Z');
      if (outcome === 'failed')
        sendEventMock.mockRejectedValueOnce(new Error('Revoke unavailable'));
      let renderer!: ReturnType<typeof renderCard>;
      await act(async () => {
        renderer = renderCard({
          ...timedPendingApproval,
          status: 'approved',
          autoApproval: { grantId: 'grant-1', expiresAt: '2026-04-10T12:05:00Z', revokedAt: null },
        });
      });
      expect(getNodeText(renderer.root)).toContain('Expires in 1 min');
      await act(async () => {
        findButtonByText(renderer.root, 'Stop auto-approval').props.onClick();
      });
      expect(getNodeText(renderer.root)).toContain(
        outcome === 'failed' ? 'Revoke unavailable' : 'Submitted'
      );
      act(() => {
        vi.advanceTimersByTime(45_000);
      });
      const text = getNodeText(renderer.root);
      expect(text).toContain('Auto-approval expired');
      expect(text).not.toContain('Submitted');
      expect(text).not.toContain('Revoke unavailable');
      renderer.unmount();
    }
  );

  it.each([
    ['2026-04-10T12:08:00Z', 'Auto-approval active', 'Expires in 2 min'],
    ['2026-04-10T12:11:00Z', 'Auto-approval expired', undefined],
  ])(
    'uses the current clock for a delayed grant edit arriving at %s',
    async (arrival, status, countdown) => {
      vi.useFakeTimers();
      vi.setSystemTime('2026-04-10T12:00:00Z');
      let renderer!: ReturnType<typeof renderCard>;
      await act(async () => {
        renderer = renderCard(timedPendingApproval);
      });
      vi.setSystemTime(arrival);
      await act(async () => {
        renderer.update(
          React.createElement(ToolApprovalCard, {
            ...approvalContext,
            approval: {
              ...timedPendingApproval,
              status: 'approved',
              autoApproval: {
                grantId: 'grant-1',
                expiresAt: '2026-04-10T12:10:00Z',
                revokedAt: null,
              },
            },
          })
        );
      });
      const text = getNodeText(renderer.root);
      expect(text).toContain(status);
      if (countdown) expect(text).toContain(countdown);
      else expect(text).not.toContain('Stop auto-approval');
      renderer.unmount();
    }
  );

  it('keeps the terminal expired server state authoritative before the deadline', () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-04-17T12:00:00Z');

    const renderer = renderCard({
      ...pendingApproval,
      status: 'expired',
      expiresAt: '2026-04-17T13:00:00Z',
    });
    const buttonLabels = renderer.root.findAllByType('button').map((node) => getNodeText(node));

    expect(getNodeText(renderer.root)).toContain('Approval expired');
    expect(buttonLabels.some((label) => label.includes('Approve'))).toBe(false);
    expect(buttonLabels.some((label) => label.includes('Deny'))).toBe(false);

    renderer.unmount();
  });

  it('does not submit when an action is clicked after effective expiry', () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-04-17T11:59:59Z');

    const renderer = renderCard({
      ...pendingApproval,
      expiresAt: '2026-04-17T12:00:00Z',
    });
    const approveClick = findButtonByText(renderer.root, 'Approve').props.onClick;

    vi.setSystemTime('2026-04-17T12:00:00Z');
    act(() => {
      approveClick();
    });

    expect(sendEventMock).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it.each(['not-a-timestamp', '0', '2026-02-30T12:00:00Z'])(
    'keeps a pending approval with invalid expiry timestamp %s actionable',
    (expiresAt) => {
      const renderer = renderCard({
        ...pendingApproval,
        expiresAt,
      });

      expect(getNodeText(renderer.root)).toContain('Waiting for');
      expect(findButtonByText(renderer.root, 'Approve')).toBeDefined();
      expect(findButtonByText(renderer.root, 'Deny')).toBeDefined();

      renderer.unmount();
    }
  );

  it("shows a pending approval in another thread's view without its decisions", () => {
    const renderer = renderCard(timedPendingApproval, { readOnly: true });
    const text = getNodeText(renderer.root);
    const buttonLabels = renderer.root.findAllByType('button').map((node) => getNodeText(node));

    expect(text).toContain('web_search');
    expect(text).toContain('release date');
    expect(buttonLabels.some((label) => /approve|deny/i.test(label))).toBe(false);
    expect(findButtonByText(renderer.root, 'Approve')).toBeUndefined();
    expect(findButtonByText(renderer.root, 'Deny')).toBeUndefined();

    renderer.unmount();
  });

  it("shows an active auto-approval in another thread's view without Stop", () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-04-10T12:05:00Z');
    const renderer = renderCard(
      {
        ...timedPendingApproval,
        status: 'approved',
        resolvedAt: '2026-04-10T12:01:00Z',
        resolvedBy: '@alice:example.org',
        autoApproval: { grantId: 'grant-1', expiresAt: '2026-04-10T12:11:00Z', revokedAt: null },
      },
      { readOnly: true }
    );

    expect(getNodeText(renderer.root)).toContain('Auto-approval active');
    expect(findButtonByText(renderer.root, 'Stop auto-approval')).toBeUndefined();

    renderer.unmount();
  });

  it('renders pending approvals with action buttons', () => {
    const renderer = renderCard();
    const text = getNodeText(renderer.root);

    expect(text).toContain('web_search');
    expect(text).toContain('Waiting for');
    expect(text).toContain('Show all arguments');
    expect(text).toContain('release date');
    expect(text).toContain('Approve');
    expect(text).toContain('Deny');

    renderer.unmount();
  });

  it('sends approval responses as Matrix events in the source thread', async () => {
    sendEventMock.mockResolvedValue(undefined);
    const renderer = renderCard();

    await act(async () => {
      findButtonByText(renderer.root, 'Approve').props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sendEventMock).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_TOOL_APPROVAL_RESPONSE_EVENT,
      {
        status: 'approved',
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: '$thread-root',
          is_falling_back: true,
          'm.in_reply_to': {
            event_id: '$approval',
          },
        },
      }
    );

    renderer.unmount();
  });

  it('offers exact timed choices to the original approver and sends the literal duration', async () => {
    sendEventMock.mockResolvedValue(undefined);
    const renderer = renderCard(timedPendingApproval);
    const text = getNodeText(renderer.root);

    expect(text).toContain('requested by you');
    expect(text).toContain('this thread, requester, agent, and tool');
    expect(text).toContain('Arguments may differ');
    expect(findButtonByText(renderer.root, 'Approve once')).toBeDefined();
    expect(findButtonByText(renderer.root, '5 min, Auto-approve for 5 minutes')).toBeDefined();
    expect(findButtonByText(renderer.root, '10 min, Auto-approve for 10 minutes')).toBeDefined();
    expect(findButtonByText(renderer.root, '30 min, Auto-approve for 30 minutes')).toBeDefined();

    await act(async () => {
      findButtonByText(renderer.root, '10 min, Auto-approve for 10 minutes').props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sendEventMock).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_TOOL_APPROVAL_RESPONSE_EVENT,
      {
        status: 'approved',
        auto_approve_seconds: 600,
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: '$thread-root',
          is_falling_back: true,
          'm.in_reply_to': {
            event_id: '$approval',
          },
        },
      }
    );
    expect(getNodeText(renderer.root)).toContain('Submitted. Waiting for room update.');

    renderer.unmount();
  });

  it('hides all approval actions from anyone except the named approver', () => {
    currentUserId = '@other:example.org';
    const renderer = renderCard(timedPendingApproval);
    const text = getNodeText(renderer.root);

    expect(text).not.toContain('Approve');
    expect(text).not.toContain('Deny');
    expect(text).not.toContain('Auto-approve');
    expect(sendEventMock).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it('closes an open deny form when a prop edit names another approver', () => {
    const renderer = renderCard();

    act(() => {
      findButtonByText(renderer.root, 'Deny').props.onClick();
    });
    expect(getNodeText(renderer.root)).toContain('Confirm Deny');

    act(() => {
      renderer.update(
        React.createElement(ToolApprovalCard, {
          approval: {
            ...pendingApproval,
            approverUserId: '@other:example.org',
          },
          ...approvalContext,
        })
      );
    });

    expect(getNodeText(renderer.root)).not.toContain('Confirm Deny');
    expect(sendEventMock).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it('keeps an explicitly non-approvable card denyable without approval controls', () => {
    const renderer = renderCard({ ...timedPendingApproval, approvable: false });
    const text = getNodeText(renderer.root);

    expect(text).toContain('This request cannot be approved here.');
    expect(text).not.toContain('Approve once');
    expect(text).not.toContain('Auto-approve');
    expect(findButtonByText(renderer.root, 'Deny')).toBeDefined();

    renderer.unmount();
  });

  it('says why a call whose arguments are too large can only be denied', () => {
    const renderer = renderCard({
      ...timedPendingApproval,
      arguments: {},
      argumentsTruncated: true,
      approvable: false,
    });
    const text = getNodeText(renderer.root);

    expect(text).toContain('The arguments are too large to preview.');
    expect(text).toContain(
      'The arguments are too large to review, so this request can only be denied.'
    );
    expect(text).not.toContain('This request cannot be approved here.');
    expect(text).not.toContain('Show all arguments');
    expect(findButtonByText(renderer.root, 'Deny')).toBeDefined();

    renderer.unmount();
  });

  it('allows a failed timed response to be retried', async () => {
    sendEventMock
      .mockRejectedValueOnce(new Error('Matrix send failed'))
      .mockResolvedValueOnce(undefined);
    const renderer = renderCard(timedPendingApproval);

    await act(async () => {
      findButtonByText(renderer.root, '5 min, Auto-approve for 5 minutes').props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getNodeText(renderer.root)).toContain('Matrix send failed');

    await act(async () => {
      findButtonByText(renderer.root, '5 min, Auto-approve for 5 minutes').props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sendEventMock).toHaveBeenCalledTimes(2);
    expect(getNodeText(renderer.root)).toContain('Submitted. Waiting for room update.');

    renderer.unmount();
  });

  it('keeps an active originating grant inspectable in collapsed history and submits a literal revoke request', async () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-04-10T12:05:00Z');
    sendEventMock.mockResolvedValue(undefined);
    const renderer = renderCard({
      ...timedPendingApproval,
      status: 'approved',
      resolvedAt: '2026-04-10T12:01:00Z',
      resolvedBy: '@alice:example.org',
      autoApproval: {
        grantId: 'grant-1',
        expiresAt: '2026-04-10T12:11:00Z',
        revokedAt: null,
      },
    });

    expect(getNodeText(renderer.root)).toContain('Auto-approval active');
    expect(getNodeText(renderer.root)).toContain('Arguments may differ');
    expect(getNodeText(renderer.root)).toContain('Show all arguments');

    await act(async () => {
      findButtonByText(renderer.root, 'Stop auto-approval').props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sendEventMock).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_TOOL_APPROVAL_RESPONSE_EVENT,
      {
        action: 'revoke_auto_approval',
        grant_id: 'grant-1',
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: '$thread-root',
          is_falling_back: true,
          'm.in_reply_to': {
            event_id: '$approval',
          },
        },
      }
    );
    expect(getNodeText(renderer.root)).toContain('Submitted. Waiting for room update.');

    renderer.unmount();
  });

  it('uses the renderer thread scope when an approved edit omits thread_id', () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-04-10T12:01:00Z');
    const renderer = renderCard({
      ...timedPendingApproval,
      status: 'approved',
      threadId: null,
      resolvedAt: '2026-04-10T12:01:00Z',
      resolvedBy: '@alice:example.org',
      autoApproval: {
        grantId: 'grant-1',
        expiresAt: '2026-04-10T12:11:00Z',
        revokedAt: null,
      },
    });

    expect(getNodeText(renderer.root)).toContain('Expires in 10 min');
    expect(findButtonByText(renderer.root, 'Stop auto-approval')).toBeDefined();

    renderer.unmount();
  });

  it('enables revoke after the same mounted card receives its timed grant edit', async () => {
    sendEventMock.mockResolvedValue(undefined);
    const renderer = renderCard(timedPendingApproval);

    await act(async () => {
      findButtonByText(renderer.root, '10 min, Auto-approve for 10 minutes').props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getNodeText(renderer.root)).toContain('Submitted');

    await act(async () => {
      renderer.update(
        React.createElement(ToolApprovalCard, {
          approval: {
            ...timedPendingApproval,
            status: 'approved',
            resolvedAt: '2026-04-10T12:01:00Z',
            resolvedBy: '@alice:example.org',
            autoApproval: {
              grantId: 'grant-1',
              expiresAt: '2999-04-10T12:11:00Z',
              revokedAt: null,
            },
          },
          ...approvalContext,
        })
      );
      await Promise.resolve();
    });

    expect(getNodeText(renderer.root)).not.toContain('Submitted');
    await act(async () => {
      findButtonByText(renderer.root, 'Stop auto-approval').props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sendEventMock).toHaveBeenCalledTimes(2);
    expect(sendEventMock.mock.calls[1]![2]).toMatchObject({
      action: 'revoke_auto_approval',
      grant_id: 'grant-1',
    });

    renderer.unmount();
  });

  it('lets a remote grant edit supersede an unsettled timed send', async () => {
    const deferred = createDeferred();
    sendEventMock.mockImplementationOnce(() => deferred.promise).mockResolvedValueOnce(undefined);
    const renderer = renderCard(timedPendingApproval);

    await act(async () => {
      findButtonByText(renderer.root, '10 min, Auto-approve for 10 minutes').props.onClick();
      await Promise.resolve();
    });

    await act(async () => {
      renderer.update(
        React.createElement(ToolApprovalCard, {
          approval: {
            ...timedPendingApproval,
            status: 'approved',
            resolvedAt: '2026-04-10T12:01:00Z',
            resolvedBy: '@alice:example.org',
            autoApproval: {
              grantId: 'grant-1',
              expiresAt: '2999-04-10T12:11:00Z',
              revokedAt: null,
            },
          },
          ...approvalContext,
        })
      );
      await Promise.resolve();
    });

    await act(async () => {
      findButtonByText(renderer.root, 'Stop auto-approval').props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sendEventMock).toHaveBeenCalledTimes(2);
    expect(sendEventMock.mock.calls[1]![2]).toMatchObject({ action: 'revoke_auto_approval' });

    deferred.resolve();
    renderer.unmount();
  });

  it('clears a timed send error when a remote grant edit arrives', async () => {
    sendEventMock.mockRejectedValueOnce(new Error('Matrix send failed'));
    const renderer = renderCard(timedPendingApproval);

    await act(async () => {
      findButtonByText(renderer.root, '10 min, Auto-approve for 10 minutes').props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getNodeText(renderer.root)).toContain('Matrix send failed');

    await act(async () => {
      renderer.update(
        React.createElement(ToolApprovalCard, {
          approval: {
            ...timedPendingApproval,
            status: 'approved',
            resolvedAt: '2026-04-10T12:01:00Z',
            resolvedBy: '@alice:example.org',
            autoApproval: {
              grantId: 'grant-1',
              expiresAt: '2999-04-10T12:11:00Z',
              revokedAt: null,
            },
          },
          ...approvalContext,
        })
      );
      await Promise.resolve();
    });

    expect(getNodeText(renderer.root)).not.toContain('Matrix send failed');
    expect(findButtonByText(renderer.root, 'Stop auto-approval')).toBeDefined();

    renderer.unmount();
  });

  it('clears revoke submission state when the backend edit confirms revocation', async () => {
    sendEventMock.mockResolvedValue(undefined);
    const activeApproval: ToolApprovalData = {
      ...timedPendingApproval,
      status: 'approved',
      resolvedAt: '2026-04-10T12:01:00Z',
      resolvedBy: '@alice:example.org',
      autoApproval: {
        grantId: 'grant-1',
        expiresAt: '2999-04-10T12:11:00Z',
        revokedAt: null,
      },
    };
    const renderer = renderCard(activeApproval);

    await act(async () => {
      findButtonByText(renderer.root, 'Stop auto-approval').props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getNodeText(renderer.root)).toContain('Submitted');

    await act(async () => {
      renderer.update(
        React.createElement(ToolApprovalCard, {
          approval: {
            ...activeApproval,
            autoApproval: {
              ...activeApproval.autoApproval!,
              revokedAt: '2026-04-10T12:04:00Z',
            },
          },
          ...approvalContext,
        })
      );
      await Promise.resolve();
    });

    expect(getNodeText(renderer.root)).toContain('Auto-approval stopped');
    expect(getNodeText(renderer.root)).not.toContain('Submitted');
    expect(getNodeText(renderer.root)).not.toContain('Stop auto-approval');

    renderer.unmount();
  });

  it('hides revoke from anyone except the named approver', () => {
    currentUserId = '@other:example.org';
    const renderer = renderCard({
      ...timedPendingApproval,
      status: 'approved',
      resolvedAt: '2026-04-10T12:01:00Z',
      resolvedBy: '@alice:example.org',
      autoApproval: {
        grantId: 'grant-1',
        expiresAt: '2999-04-10T12:11:00Z',
        revokedAt: null,
      },
    });

    expect(getNodeText(renderer.root)).toContain('Auto-approval active');
    expect(getNodeText(renderer.root)).not.toContain('Stop auto-approval');

    renderer.unmount();
  });

  it.each([
    [
      'expired',
      { grantId: 'grant-1', expiresAt: '2026-04-10T12:05:00Z', revokedAt: null },
      'Auto-approval expired',
    ],
    [
      'revoked',
      {
        grantId: 'grant-1',
        expiresAt: '2026-04-10T12:11:00Z',
        revokedAt: '2026-04-10T12:04:00Z',
      },
      'Auto-approval stopped',
    ],
  ] as const)('shows an expanded %s grant without a revoke action', (_state, grant, label) => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-04-10T12:05:00Z');
    const renderer = renderCard({
      ...timedPendingApproval,
      status: 'approved',
      resolvedAt: '2026-04-10T12:01:00Z',
      resolvedBy: '@alice:example.org',
      autoApproval: grant,
    });

    expect(getNodeText(renderer.root)).toContain(label);
    expect(getNodeText(renderer.root)).toContain('Show all arguments');
    expect(getNodeText(renderer.root)).not.toContain('Stop auto-approval');

    renderer.unmount();
  });

  it('resets submitted state when the card identity changes', async () => {
    sendEventMock.mockResolvedValue(undefined);
    const renderer = renderCard();

    await act(async () => {
      findButtonByText(renderer.root, 'Approve').props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getNodeText(renderer.root)).toContain('Submitted');

    await act(async () => {
      renderer.update(
        React.createElement(ToolApprovalCard, {
          approval: { ...pendingApproval, approvalId: 'approval-2' },
          ...approvalContext,
          eventId: '$approval-2',
        })
      );
      await Promise.resolve();
    });

    expect(getNodeText(renderer.root)).toContain('Waiting for');
    expect(findButtonByText(renderer.root, 'Approve')).toBeDefined();

    renderer.unmount();
  });

  it('ignores rapid duplicate approve clicks before loading state re-renders', async () => {
    const deferred = createDeferred();
    sendEventMock.mockImplementation(() => deferred.promise);
    const renderer = renderCard();

    await act(async () => {
      const approveButton = findButtonByText(renderer.root, 'Approve');
      approveButton.props.onClick();
      approveButton.props.onClick();
      await Promise.resolve();
    });

    expect(sendEventMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      deferred.resolve();
      await deferred.promise;
      await Promise.resolve();
      await Promise.resolve();
    });

    renderer.unmount();
  });

  it('collects an optional deny reason before submitting', async () => {
    sendEventMock.mockResolvedValue(undefined);
    const renderer = renderCard();

    act(() => {
      findButtonByText(renderer.root, 'Deny').props.onClick();
    });

    const input = renderer.root.findByType('input');
    expect(input.props['aria-label']).toBe('Deny reason (optional)');

    act(() => {
      input.props.onChange({ currentTarget: { value: 'Needs approval from ops' } });
    });

    await act(async () => {
      renderer.root.findByType('form').props.onSubmit({
        preventDefault: vi.fn(),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sendEventMock).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_TOOL_APPROVAL_RESPONSE_EVENT,
      {
        status: 'denied',
        reason: 'Needs approval from ops',
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: '$thread-root',
          is_falling_back: true,
          'm.in_reply_to': {
            event_id: '$approval',
          },
        },
      }
    );

    renderer.unmount();
  });

  it('sends null as the deny reason when the input is blank', async () => {
    sendEventMock.mockResolvedValue(undefined);
    const renderer = renderCard();

    act(() => {
      findButtonByText(renderer.root, 'Deny').props.onClick();
    });

    await act(async () => {
      renderer.root.findByType('form').props.onSubmit({
        preventDefault: vi.fn(),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sendEventMock).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_TOOL_APPROVAL_RESPONSE_EVENT,
      expect.objectContaining({
        status: 'denied',
        reason: null,
      })
    );

    renderer.unmount();
  });

  it('ignores rapid duplicate deny submissions before loading state disables the form', async () => {
    const deferred = createDeferred();
    sendEventMock.mockImplementation(() => deferred.promise);
    const renderer = renderCard();

    act(() => {
      findButtonByText(renderer.root, 'Deny').props.onClick();
    });

    const input = renderer.root.findByType('input');

    act(() => {
      input.props.onChange({ currentTarget: { value: 'Needs approval from ops' } });
    });

    await act(async () => {
      const denyForm = renderer.root.findByType('form');
      denyForm.props.onSubmit({ preventDefault: vi.fn() });
      denyForm.props.onSubmit({ preventDefault: vi.fn() });
      await Promise.resolve();
    });

    expect(sendEventMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      deferred.resolve();
      await deferred.promise;
      await Promise.resolve();
      await Promise.resolve();
    });

    renderer.unmount();
  });

  it('falls back to the parsed approval thread id when no thread id prop is provided', async () => {
    sendEventMock.mockResolvedValue(undefined);
    const renderer = renderCard(pendingApproval, { threadId: undefined });

    await act(async () => {
      findButtonByText(renderer.root, 'Approve').props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sendEventMock).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_TOOL_APPROVAL_RESPONSE_EVENT,
      expect.objectContaining({
        'm.relates_to': expect.objectContaining({
          event_id: '$thread-root',
        }),
      })
    );

    renderer.unmount();
  });

  it('falls back to the approval event id when no thread root is available anywhere', async () => {
    sendEventMock.mockResolvedValue(undefined);
    const renderer = renderCard(
      {
        ...pendingApproval,
        threadId: null,
      },
      { threadId: undefined }
    );

    await act(async () => {
      findButtonByText(renderer.root, 'Approve').props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sendEventMock).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_TOOL_APPROVAL_RESPONSE_EVENT,
      expect.objectContaining({
        'm.relates_to': expect.objectContaining({
          event_id: '$approval',
        }),
      })
    );

    renderer.unmount();
  });

  it('keeps pending approvals submitted until the event edit arrives', async () => {
    sendEventMock.mockResolvedValue(undefined);
    const renderer = renderCard();

    await act(async () => {
      findButtonByText(renderer.root, 'Approve').props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });

    const text = getNodeText(renderer.root);
    const buttonLabels = renderer.root.findAllByType('button').map((node) => getNodeText(node));

    expect(text).toContain('Submitted');
    expect(text).toContain('Submitted. Waiting for room update.');
    expect(text).not.toContain('Pending approval');
    expect(buttonLabels.some((label) => label.includes('Approve'))).toBe(false);
    expect(buttonLabels.some((label) => label.includes('Deny'))).toBe(false);

    renderer.unmount();
  });

  it('keeps a submitted standalone decision pending through its local deadline', async () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-09-12T12:00:00Z');
    const approval = { ...pendingApproval, expiresAt: '2026-09-12T12:00:01Z' };
    let renderer!: ReturnType<typeof renderCard>;
    act(() => {
      renderer = renderCard(approval);
    });
    await act(async () => {
      findButtonByText(renderer.root, 'Approve').props.onClick();
    });
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(getNodeText(renderer.root)).toContain('Submitted. Waiting for room update.');
    // Only the arguments toggle stays usable once a decision is submitted.
    expect(
      renderer.root
        .findAllByType('button')
        .filter((button) => !button.props.disabled && button.props['aria-expanded'] === undefined)
    ).toHaveLength(0);
    act(() =>
      renderer.update(
        React.createElement(ToolApprovalCard, {
          approval: { ...approval, status: 'approved' },
          ...approvalContext,
        })
      )
    );
    expect(getNodeText(renderer.root)).toContain('Approved');
    expect(getNodeText(renderer.root)).not.toContain('Submitted');
    renderer.unmount();
  });

  it('retains denied approval evidence in collapsed history', () => {
    const renderer = renderCard({
      ...pendingApproval,
      status: 'denied',
      resolvedAt: '2026-04-10T12:05:00Z',
      resolvedBy: '@ops:example.org',
      resolutionReason: 'Missing justification',
    });

    const text = getNodeText(renderer.root);

    expect(text).toContain('web_search');
    expect(text).toContain('Denied by ops');
    expect(text).toContain('Show all arguments');
    expect(text).toContain('release date');
    expect(
      renderer.root.findByProps({ 'aria-label': 'Resolved tool approval request' }).props.open
    ).not.toBe(true);
    expect(text).not.toContain('Approve');
    expect(text).not.toContain('Confirm Deny');
    expect(text).toContain('Reason: Missing justification');

    renderer.unmount();
  });

  it('moves focus into the deny form and restores it to the deny trigger on cancel', () => {
    const nodeMocks: {
      denyInput?: { focus: ReturnType<typeof vi.fn> };
      denyTrigger?: { focus: ReturnType<typeof vi.fn> };
    } = {};

    const createNodeMock = (element: React.ReactElement<Record<string, unknown>>) => {
      if (element.type === 'button') {
        const label = getReactNodeText(element.props.children as React.ReactNode);
        const node = { focus: vi.fn() };

        if (label === 'Deny') {
          nodeMocks.denyTrigger = node;
        }

        return node;
      }

      if (element.type === 'input' && element.props['aria-label'] === 'Deny reason (optional)') {
        const node = { focus: vi.fn() };
        nodeMocks.denyInput = node;
        return node;
      }

      return null;
    };

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(ToolApprovalCard, {
          approval: pendingApproval,
          ...approvalContext,
        }),
        { createNodeMock }
      );
    });

    act(() => {
      findButtonByText(renderer.root, 'Deny').props.onClick();
    });

    expect(nodeMocks.denyInput?.focus).toHaveBeenCalledTimes(1);

    act(() => {
      findButtonByText(renderer.root, 'Cancel').props.onClick();
    });

    expect(nodeMocks.denyTrigger?.focus).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('clears stale local errors after the approval resolves via props', async () => {
    sendEventMock.mockRejectedValueOnce(new Error('Matrix send failed'));
    const renderer = renderCard();

    await act(async () => {
      findButtonByText(renderer.root, 'Approve').props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getNodeText(renderer.root)).toContain('Matrix send failed');

    await act(async () => {
      renderer.update(
        React.createElement(ToolApprovalCard, {
          approval: {
            ...pendingApproval,
            status: 'approved',
            resolvedAt: '2026-04-10T12:05:00Z',
            resolvedBy: '@ops:example.org',
          },
          ...approvalContext,
        })
      );
      await Promise.resolve();
    });

    const text = getNodeText(renderer.root);

    expect(text).toContain('Approved');
    expect(text).not.toContain('Matrix send failed');

    renderer.unmount();
  });
});
