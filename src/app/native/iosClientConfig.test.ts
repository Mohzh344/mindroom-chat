import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { iosClientConfig } from '../../../scripts/ios-client-config.mjs';
import { buildWatchServerConfig } from '../account/watch/watchServerConfig';
import { resolveComputerApiUrl } from '../computer/api';
import type { ClientConfig } from '../config/useClientConfig';
import { resolveIOSPushConfig, resolveNativePushConfig } from '../notifications/push/iosPush';

const source = readFileSync(new URL('../../../config/mindroom.json', import.meta.url), 'utf8');
const settings = JSON.parse(
  readFileSync(new URL('../../../config/mindroom.ios.json', import.meta.url), 'utf8')
);

describe('bundled iOS client config', () => {
  it('turns canvases on, libraries only in iOS, keeps computers opt-in until deployment', () => {
    const base = JSON.parse(source);
    const ios = JSON.parse(iosClientConfig(source, settings));
    expect(base.mindroom.canvas).toEqual({ enabled: true, libraries: false });
    expect(base.mindroom.computers.apiUrl).toBe('');
    expect(ios.mindroom.canvas).toEqual({ enabled: true, libraries: true });
    expect(ios.mindroom.computers.apiUrl).toBe('');
    expect(resolveComputerApiUrl(ios.mindroom.computers.apiUrl)).toBeUndefined();
    expect({
      ...ios,
      mindroom: { ...ios.mindroom, canvas: undefined, computers: undefined },
    }).toEqual({
      ...base,
      mindroom: { ...base.mindroom, canvas: undefined, computers: undefined },
    });
  });

  it('leaves call server discovery enabled on the Watch', () => {
    const ios: ClientConfig = JSON.parse(iosClientConfig(source, settings));
    const userId = '@viewer:example.org';
    expect(buildWatchServerConfig(userId, ios.mindroom?.computers)).toStrictEqual({ userId });
  });

  it('turns push on in the iOS app, through the MindRoom push gateway', () => {
    // Without it the app registers no pusher with any account's homeserver: only pushers another
    // client left behind push, without the account tag a tap needs to open the right account.
    const push = resolveIOSPushConfig(JSON.parse(iosClientConfig(source, settings)));
    expect(push).toMatchObject({
      appId: 'chat.mindroom.app',
      gatewayUrl: 'https://push.mindroom.chat/_matrix/push/v1/notify',
    });
  });

  it('turns push on in the Android app, through the MindRoom push gateway', () => {
    const push = resolveNativePushConfig(JSON.parse(iosClientConfig(source, settings)), 'android');
    expect(push).toMatchObject({
      platform: 'android',
      appId: 'com.mindroom_ai.app',
      gatewayUrl: 'https://push.mindroom.chat/_matrix/push/v1/notify',
      appDisplayName: 'MindRoom Android',
      format: 'full',
    });
  });

  it('lets operators select or disable the computer service without modifying shared config', () => {
    const custom = JSON.parse(iosClientConfig(source, settings, 'https://computer.example.org'));
    expect(resolveComputerApiUrl(custom.mindroom.computers.apiUrl)).toBe(
      'https://computer.example.org'
    );
    expect(JSON.parse(iosClientConfig(source, settings, '')).mindroom.computers.apiUrl).toBe('');
  });

  it('uses the iOS build in Xcode Cloud and phone builds', () => {
    const script = readFileSync(
      new URL('../../../ios/App/ci_scripts/ci_pre_xcodebuild.sh', import.meta.url),
      'utf8'
    );
    const phone = readFileSync(new URL('../../../scripts/ios-phone.mjs', import.meta.url), 'utf8');
    const fastlane = readFileSync(
      new URL('../../../ios/App/fastlane/Fastfile', import.meta.url),
      'utf8'
    );
    expect(script).toContain('npm run build:ios');
    expect(fastlane).toContain('npm run build:ios && npx cap sync ios');
    expect(fastlane).not.toContain('npm run build && npx cap sync ios');
    expect(phone).toContain("await run('npm', ['run', 'build:ios'])");
  });

  it('builds the iOS web app with the bundled client plugins, as `just build` does', () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')
    ) as { scripts: Record<string, string> };
    const justfile = readFileSync(new URL('../../../justfile', import.meta.url), 'utf8');
    expect(pkg.scripts['build:ios']).toMatch(/^scripts\/build\.sh && /);
    expect(justfile).toMatch(/^build:\n {4}scripts\/build\.sh\n/m);
  });
});
