import { describe, expect, it } from 'vitest';
import {
  getActivityInvitesPath,
  getActivityPath,
  getActivityRoomPath,
  getSpaceThreadsPath,
  getThreadsRoomPath,
  getUsagePath,
  isAuxiliaryWindowPath,
  isQuickCapturePath,
  isRoomIdOrAliasSegment,
  isShellApprovalPath,
  matchesIndexPath,
} from './pathUtils';
import { HOME_PATH, THREADS_PATH } from './paths';

describe('Activity and Threads paths', () => {
  it('addresses the sections and their invite list', () => {
    expect(getActivityPath()).toBe('/activity/');
    expect(getActivityInvitesPath()).toBe('/activity/invites/');
    expect(getUsagePath()).toBe('/usage/');
  });

  it('puts a room, and an event of it, inside the section', () => {
    expect(getActivityRoomPath('!r:x')).toBe('/activity/!r%3Ax');
    expect(getActivityRoomPath('!r:x', '$e')).toBe('/activity/!r%3Ax/%24e');
    expect(getThreadsRoomPath('#a:x')).toBe('/threads/%23a%3Ax');
    expect(getSpaceThreadsPath('!space:example.org')).toBe('/!space%3Aexample.org/threads');
  });
});

it('matches mixed-case section indexes without matching descendant routes', () => {
  expect(matchesIndexPath('/Threads/', THREADS_PATH)).toBe(true);
  expect(matchesIndexPath('/Home/', HOME_PATH)).toBe(true);
  expect(matchesIndexPath('/Threads/!r:example.org/', THREADS_PATH)).toBe(false);
});

describe('isQuickCapturePath', () => {
  it('knows the widget page, with or without its trailing slash, under the base path', () => {
    expect(isQuickCapturePath('/quick-capture/', '/')).toBe(true);
    expect(isQuickCapturePath('/quick-capture', '/')).toBe(true);
    expect(isQuickCapturePath('/chat/quick-capture/', '/chat')).toBe(true);
    expect(isQuickCapturePath('/chat/quick-capture', '/chat')).toBe(true);
  });

  it('reads the app base path when given none', () => {
    expect(isQuickCapturePath('/quick-capture/')).toBe(true);
    expect(isQuickCapturePath('/home/')).toBe(false);
  });

  it('leaves every other page to the app', () => {
    expect(isQuickCapturePath('/', '/')).toBe(false);
    expect(isQuickCapturePath('/home/', '/')).toBe(false);
    expect(isQuickCapturePath('/quick-capture/more/', '/')).toBe(false);
    expect(isQuickCapturePath('/quick-captured/', '/')).toBe(false);
    expect(isQuickCapturePath('/quick-capture/', '/chat')).toBe(false);
    expect(isQuickCapturePath('/chatter/quick-capture/', '/chat')).toBe(false);
  });
});

describe('isShellApprovalPath and isAuxiliaryWindowPath', () => {
  it('matches the floating shell-approval route with or without trailing slash', () => {
    expect(isShellApprovalPath('/shell-approval/', '/')).toBe(true);
    expect(isShellApprovalPath('/shell-approval', '/')).toBe(true);
    expect(isShellApprovalPath('/chat/shell-approval/', '/chat')).toBe(true);
    expect(isShellApprovalPath('/home/', '/')).toBe(false);
    expect(isAuxiliaryWindowPath('/shell-approval/', '/')).toBe(true);
    expect(isAuxiliaryWindowPath('/quick-capture/', '/')).toBe(true);
    expect(isAuxiliaryWindowPath('/home/', '/')).toBe(false);
  });
});

describe('isRoomIdOrAliasSegment', () => {
  it('recognizes Matrix room ID and alias prefixes and rejects reserved segments', () => {
    expect(isRoomIdOrAliasSegment('!room:example.org')).toBe(true);
    expect(isRoomIdOrAliasSegment('#alias:example.org')).toBe(true);
    expect(isRoomIdOrAliasSegment('lobby')).toBe(false);
    expect(isRoomIdOrAliasSegment('threads')).toBe(false);
    expect(isRoomIdOrAliasSegment('')).toBe(false);
  });
});
