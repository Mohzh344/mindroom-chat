// @ts-check
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { afterEach, test } from 'node:test';
import {
  PENDING_SHA256,
  bumpDesktopHelperPin,
  compareCalVerTags,
  normalizeReleaseTag,
  validateSha256,
  verifyReleaseAsset,
} from './bump-desktop-helper-pin.mjs';
import { readHelperPin } from './fetch-desktop-helper.mjs';

/** @type {string[]} */
const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** @param {Record<string, unknown>} [overrides] */
function makePinFile(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindroom-bump-pin-'));
  tempDirs.push(dir);
  const pinPath = path.join(dir, 'desktop-helper-pin.json');
  const pin = {
    repo: 'mindroom-ai/mindroom',
    tag: 'v2026.11.749',
    asset: 'MindRoom-Desktop-Helper-arm64.tar.gz',
    sha256: 'a'.repeat(64),
    bundleId: 'chat.mindroom.desktophelper',
    teamId: 'DNA6966LGZ',
    ...overrides,
  };
  fs.writeFileSync(pinPath, `${JSON.stringify(pin, null, 2)}\n`, 'utf8');
  return pinPath;
}

test('normalizeReleaseTag accepts tag or version and rejects invalid or conflicting inputs', () => {
  assert.equal(normalizeReleaseTag({ tag: 'v2026.11.750' }), 'v2026.11.750');
  assert.equal(normalizeReleaseTag({ version: '2026.11.750' }), 'v2026.11.750');
  assert.equal(normalizeReleaseTag({ version: 'v2026.1.9' }), 'v2026.1.9');
  assert.equal(
    normalizeReleaseTag({ tag: 'v2026.11.750', version: '2026.11.750' }),
    'v2026.11.750'
  );

  for (const input of [
    {},
    { tag: '' },
    { tag: '2026.11.750' },
    { tag: 'v2026.11.750-rc1' },
    { tag: '../v2026.11.750' },
    { version: 'latest' },
    { tag: 'v2026.11.750', version: '2026.11.751' },
  ]) {
    assert.throws(() => normalizeReleaseTag(input));
  }
});

test('validateSha256 accepts lowercase 64-hex digests and rejects invalid or pending digests', () => {
  const valid = '0123456789abcdef'.repeat(4);
  assert.equal(validateSha256(valid), valid);
  assert.equal(validateSha256(`  ${valid}\n`), valid);

  for (const bad of ['', 'deadbeef', 'A'.repeat(64), 'g'.repeat(64), PENDING_SHA256, null]) {
    assert.throws(() => validateSha256(bad));
  }
});

test('bumpDesktopHelperPin updates tag and sha256 while preserving static pin fields', async () => {
  const pinPath = makePinFile();
  const nextSha = 'b'.repeat(64);

  const res = await bumpDesktopHelperPin({
    pinPath,
    tag: 'v2026.11.750',
    sha256: nextSha,
  });

  assert.equal(res.changed, true);
  assert.equal(res.previousTag, 'v2026.11.749');
  assert.equal(res.previousSha256, 'a'.repeat(64));
  assert.equal(
    res.url,
    'https://github.com/mindroom-ai/mindroom/releases/download/v2026.11.750/MindRoom-Desktop-Helper-arm64.tar.gz'
  );

  const writtenText = fs.readFileSync(pinPath, 'utf8');
  assert.ok(writtenText.endsWith('\n'));
  assert.deepEqual(readHelperPin(pinPath), {
    repo: 'mindroom-ai/mindroom',
    tag: 'v2026.11.750',
    asset: 'MindRoom-Desktop-Helper-arm64.tar.gz',
    sha256: nextSha,
    bundleId: 'chat.mindroom.desktophelper',
    teamId: 'DNA6966LGZ',
  });
});

test('bumpDesktopHelperPin is a no-op when pin is already up to date', async () => {
  const sha = 'c'.repeat(64);
  const pinPath = makePinFile({ tag: 'v2026.11.750', sha256: sha });
  const beforeMtime = fs.statSync(pinPath).mtimeMs;

  const res = await bumpDesktopHelperPin({
    pinPath,
    version: '2026.11.750',
    sha256: sha,
  });

  assert.equal(res.changed, false);
  assert.equal(fs.statSync(pinPath).mtimeMs, beforeMtime);
});

test('verifyReleaseAsset validates HTTP status and streamed SHA-256 digest', async () => {
  const payload = Buffer.from('fake-desktop-helper-tarball');
  const expectedSha = createHash('sha256').update(payload).digest('hex');
  /** @type {string[]} */
  const requestedUrls = [];

  /** @type {(url: string, init?: RequestInit) => Promise<Response>} */
  const okFetch = async (input) => {
    requestedUrls.push(String(input));
    return new Response(payload, { status: 200 });
  };

  const verified = await verifyReleaseAsset({
    repo: 'mindroom-ai/mindroom',
    tag: 'v2026.11.751',
    asset: 'MindRoom-Desktop-Helper-arm64.tar.gz',
    sha256: expectedSha,
    fetchImpl: okFetch,
  });
  assert.equal(verified.sha256, expectedSha);
  assert.deepEqual(requestedUrls, [
    'https://github.com/mindroom-ai/mindroom/releases/download/v2026.11.751/MindRoom-Desktop-Helper-arm64.tar.gz',
  ]);

  await assert.rejects(
    () =>
      verifyReleaseAsset({
        repo: 'mindroom-ai/mindroom',
        tag: 'v2026.11.751',
        asset: 'MindRoom-Desktop-Helper-arm64.tar.gz',
        sha256: 'd'.repeat(64),
        fetchImpl: okFetch,
      }),
    /SHA-256 mismatch/
  );

  await assert.rejects(
    () =>
      verifyReleaseAsset({
        repo: 'mindroom-ai/mindroom',
        tag: 'v2026.11.751',
        asset: 'MindRoom-Desktop-Helper-arm64.tar.gz',
        sha256: expectedSha,
        fetchImpl: async () => new Response('missing', { status: 404 }),
      }),
    /HTTP 404/
  );
});

test('CLI bumps pin file and emits JSON summary, and fails closed on invalid input', () => {
  const pinPath = makePinFile();
  const nextSha = 'e'.repeat(64);
  const scriptPath = path.resolve('scripts/bump-desktop-helper-pin.mjs');

  const ok = spawnSync(
    process.execPath,
    [scriptPath, '--pin', pinPath, '--tag', 'v2026.11.752', '--sha256', nextSha],
    { encoding: 'utf8' }
  );
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  assert.equal(parsed.changed, true);
  assert.equal(parsed.pin.tag, 'v2026.11.752');
  assert.equal(parsed.pin.sha256, nextSha);

  const noop = spawnSync(
    process.execPath,
    [scriptPath, '--pin', pinPath, '--tag', 'v2026.11.752', '--sha256', nextSha],
    { encoding: 'utf8' }
  );
  assert.equal(noop.status, 0, noop.stderr);
  assert.equal(JSON.parse(noop.stdout).changed, false);

  const bad = spawnSync(
    process.execPath,
    [scriptPath, '--pin', pinPath, '--tag', 'bad-tag', '--sha256', nextSha],
    { encoding: 'utf8' }
  );
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /Invalid release tag/);
});

test('compareCalVerTags compares year, month, and patch numerically', () => {
  assert.equal(compareCalVerTags('v2026.11.750', 'v2026.11.750'), 0);
  assert.equal(compareCalVerTags('v2026.11.750', 'v2026.11.99'), 1);
  assert.equal(compareCalVerTags('v2026.2.900', 'v2026.11.1'), -1);
  assert.equal(compareCalVerTags('v2027.1.0', 'v2026.12.999'), 1);
  assert.equal(compareCalVerTags('v2026.11.748', 'v2026.11.749'), -1);
});

test('bumpDesktopHelperPin treats older incoming tags as a no-op without downgrading or fetching', async () => {
  const currentSha = 'c'.repeat(64);
  const pinPath = makePinFile({ tag: 'v2026.11.750', sha256: currentSha });
  const beforeText = fs.readFileSync(pinPath, 'utf8');
  let fetchCalled = false;

  const res = await bumpDesktopHelperPin({
    pinPath,
    tag: 'v2026.11.749',
    sha256: 'd'.repeat(64),
    verifyAsset: true,
    fetchImpl: async () => {
      fetchCalled = true;
      return new Response('should-not-fetch', { status: 200 });
    },
  });

  assert.equal(res.changed, false);
  assert.equal(res.reason, 'older_than_current');
  assert.match(res.message, /older than current pin v2026\.11\.750/i);
  assert.equal(res.pin.tag, 'v2026.11.750');
  assert.equal(res.pin.sha256, currentSha);
  assert.equal(fetchCalled, false);
  assert.equal(fs.readFileSync(pinPath, 'utf8'), beforeText);
});

test('bumpDesktopHelperPin rejects dot-only, traversal, or non-tarball asset names', async () => {
  const pinPath = makePinFile();
  for (const badAsset of [
    '.',
    '..',
    '.hidden.tar.gz',
    'a..b.tar.gz',
    'helper.zip',
    'dir/a.tar.gz',
  ]) {
    await assert.rejects(
      () =>
        bumpDesktopHelperPin({
          pinPath,
          tag: 'v2026.11.750',
          sha256: 'e'.repeat(64),
          asset: badAsset,
        }),
      /Invalid release asset filename/
    );
  }
});
