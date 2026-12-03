import { describe, expect, it } from 'vitest';
import { buildWatchServerConfig } from './watchServerConfig';

const userId = '@bas:mindroom.chat';

describe('buildWatchServerConfig', () => {
  it('normalizes, deduplicates and sorts the deployment origins, including the default', () => {
    expect(
      buildWatchServerConfig(userId, {
        apiUrl: ' HTTPS://Example.COM:443/ ',
        trustedApiUrls: [
          'https://example.com',
          'http://192.168.1.10:8080/',
          'https://AGENT.example.org/',
          'https://agent.example.org/path',
          'https://user@example.org',
          'http://public.example.org',
        ],
      })
    ).toEqual({
      userId,
      defaultApiUrl: 'https://example.com',
      trustedApiOrigins: [
        'http://192.168.1.10:8080',
        'https://agent.example.org',
        'https://example.com',
      ],
    });
  });

  it('never sends loopback URLs as a default or a trusted origin', () => {
    expect(
      buildWatchServerConfig(userId, {
        apiUrl: 'http://127.0.0.1:8080',
        trustedApiUrls: [
          'https://localhost.',
          'https://127.18.3.2',
          'https://[::1]',
          'https://[::ffff:127.0.0.2]',
        ],
      })
    ).toEqual({ userId, trustedApiOrigins: [] });
  });

  it('distinguishes absent trust configuration from an explicit empty allowlist', () => {
    expect(buildWatchServerConfig(userId, undefined)).toEqual({ userId });
    expect(buildWatchServerConfig(userId, { trustedApiUrls: [] })).toEqual({
      userId,
      trustedApiOrigins: [],
    });
  });
});
