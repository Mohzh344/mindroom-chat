import { KnownMembership } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import {
  hasActiveMindroomAgent,
  isMindroomAgentUserId,
  isMindroomAgentUserIdForViewer,
  isMindroomOwnerUserId,
  isMindroomResponderForViewer,
} from './agentIdentity';

it('rejects malformed agent and viewer IDs', () => {
  const agent = '@mindroom_helper:example.org';
  const viewer = '@alice:example.org';
  expect(isMindroomAgentUserId([agent])).toBe(false);
  expect(isMindroomOwnerUserId(['@mindroom_router:example.org'])).toBe(false);
  expect(isMindroomAgentUserIdForViewer(agent, [viewer])).toBe(false);
  expect(isMindroomResponderForViewer(agent, [viewer], new Set())).toBe(false);
});

it('recognizes an explicitly trusted responder without a viewer ID', () => {
  const agent = '@mindroom_helper:example.org';
  expect(isMindroomResponderForViewer(agent, undefined, new Set([agent]))).toBe(true);
});

describe('hasActiveMindroomAgent', () => {
  it('recognizes joined and invited MindRoom agents', () => {
    expect(
      hasActiveMindroomAgent([
        { membership: KnownMembership.Join, userId: '@alice:example.org' },
        { membership: KnownMembership.Invite, userId: '@mindroom_helper:example.org' },
      ])
    ).toBe(true);

    expect(
      hasActiveMindroomAgent([
        { membership: KnownMembership.Join, userId: '@mindroom_helper:example.org' },
      ])
    ).toBe(true);
  });

  it('ignores departed agents and active human members', () => {
    expect(
      hasActiveMindroomAgent([
        { membership: KnownMembership.Leave, userId: '@mindroom_helper:example.org' },
        { membership: KnownMembership.Join, userId: '@alice:example.org' },
      ])
    ).toBe(false);
  });
});
