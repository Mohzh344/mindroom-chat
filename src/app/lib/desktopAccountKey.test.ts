import { describe, expect, it } from 'vitest';
import {
  desktopAccountKey,
  isDesktopAccountKey,
  normalizeHomeserverUrl,
  tryDesktopAccountKey,
} from './desktopAccountKey';

// Hashes computed independently with Python hashlib over compact UTF-8 JSON of the
// canonical homeserver and trimmed user ID.
const keyVectors = [
  {
    homeserver: 'https://matrix.example.org',
    canonicalHomeserver: 'https://matrix.example.org',
    userId: '@alice:example.org',
    digest: 'e3b293d5c8ad14a5a3af4265554e9e63f49d34231d3b73e823c3caccc2a94348',
  },
  {
    homeserver: 'https://matrix.example.org:443/',
    canonicalHomeserver: 'https://matrix.example.org',
    userId: '@alice:example.org',
    digest: 'e3b293d5c8ad14a5a3af4265554e9e63f49d34231d3b73e823c3caccc2a94348',
  },
  {
    homeserver: 'http://localhost:8008/sub/',
    canonicalHomeserver: 'http://localhost:8008/sub',
    userId: '@bob:localhost',
    digest: 'b05b135c5126d862045099b1bb117c7d78e861c9f3d176d32cc4a4aaa1a7c082',
  },
  {
    homeserver: 'https://EXAMPLE.org:443/matrix///?x=1#f',
    canonicalHomeserver: 'https://example.org/matrix',
    userId: '@álîce:example.org',
    digest: '07be3d9e7dc4c75d5f06325595ded11ce9ebd967283b99e2e341166e5d1d5de4',
  },
  {
    homeserver: ' \nHTTPS://CHAT.Example.test:443/old/../matrix///?ignored=yes#discard ',
    canonicalHomeserver: 'https://chat.example.test/matrix',
    userId: '@demo:chat.example.test',
    digest: '6e2026498db5d65a89ec9a529bc9336616a4c561a2a5b28e8f00aec6115b1896',
  },
  {
    homeserver: 'http://[2001:0DB8::1]:8080/path/%2f/',
    canonicalHomeserver: 'http://[2001:db8::1]:8080/path/%2f',
    userId: '@Zoë\\"test:example.test',
    digest: 'bba94d7da4ef3245b12923f4f22a04395560025681f73a8fa3fa91d0eeb4a810',
  },
  {
    homeserver: 'https://BÜCHER.example:443/a b/',
    canonicalHomeserver: 'https://xn--bcher-kva.example/a%20b',
    userId: '@Case:example.test',
    digest: '50830968f21b386fdc056b2df977d33fccedabeef0642e9fe94aa384e28a66da',
  },
] as const;

describe('desktop account identity', () => {
  it.each(keyVectors)('matches the fixed digest for $canonicalHomeserver', (vector) => {
    const { homeserver, canonicalHomeserver, userId, digest } = vector;
    expect(normalizeHomeserverUrl(homeserver)).toBe(canonicalHomeserver);
    expect(desktopAccountKey(homeserver, userId)).toBe(digest);
    expect(tryDesktopAccountKey(canonicalHomeserver, userId.trim())).toBe(digest);
    expect(isDesktopAccountKey(digest)).toBe(true);
  });

  it('preserves scheme, nondefault port, path and case-sensitive user IDs', () => {
    const homeserver = 'https://chat.example.test/matrix';
    const userId = '@Case:example.test';
    const original = desktopAccountKey(homeserver, userId);
    expect(desktopAccountKey('http://chat.example.test/matrix', userId)).not.toBe(original);
    expect(desktopAccountKey('https://chat.example.test:8448/matrix', userId)).not.toBe(original);
    expect(desktopAccountKey('https://chat.example.test', userId)).not.toBe(original);
    expect(desktopAccountKey(homeserver, '@case:example.test')).not.toBe(original);
    expect(normalizeHomeserverUrl('http://chat.example.test:80/?ignored=yes#discard')).toBe(
      'http://chat.example.test'
    );
  });

  it.each([
    '',
    'chat.example.test/path',
    'ftp://chat.example.test',
    'file:///test',
    'https://user@chat.example.test',
    'https://:secret@chat.example.test',
    'https://chat.example.test:65536',
  ])('rejects invalid homeservers (%j)', (homeserver) => {
    const userId = '@demo:chat.example.test';
    expect(() => desktopAccountKey(homeserver, userId)).toThrow();
    expect(tryDesktopAccountKey(homeserver, userId)).toBeNull();
  });

  it('rejects missing and whitespace-only user IDs and missing homeservers', () => {
    const homeserver = 'https://chat.example.test';
    expect(() => desktopAccountKey(homeserver, ' \t\n ')).toThrow();
    expect(tryDesktopAccountKey(homeserver, ' \t\n ')).toBeNull();
    expect(tryDesktopAccountKey(homeserver, ' @demo:chat.example.test')).toBeNull();
    expect(tryDesktopAccountKey(homeserver, null)).toBeNull();
    expect(tryDesktopAccountKey(homeserver, undefined)).toBeNull();
    expect(tryDesktopAccountKey(null, '@demo:chat.example.test')).toBeNull();
    expect(tryDesktopAccountKey(undefined, '@demo:chat.example.test')).toBeNull();
  });

  it('accepts only exactly 64 lowercase hexadecimal characters as a key', () => {
    const { digest } = keyVectors[0];
    for (const value of [
      undefined,
      null,
      0,
      {},
      `${digest}\n`,
      digest.slice(1),
      `g${digest.slice(1)}`,
      digest.toUpperCase(),
    ]) {
      expect(isDesktopAccountKey(value)).toBe(false);
    }
  });
});
