import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MINDROOM_BROWSER_EXTENSION_ID,
  MINDROOM_CHROME_WEB_STORE_EXTENSION_ID,
  NATIVE_MESSAGING_HOST_NAME,
  deriveExtensionIdFromManifestKey,
  ensureBrowserExtensionInstalled,
  inspectBrowserExtensionAvailability,
  resolveAllowedExtensionOrigins,
  resolveBundledExtensionDir,
  resolveExtensionInstallDir,
  syncBrowserExtensionFiles,
  writeNativeMessagingManifests,
} from './browserExtensionInstall';

const tempDirs: string[] = [];
const TEST_MANIFEST_KEY = Buffer.from('mindroom-test-extension-public-key-der').toString('base64');
const TEST_EXTENSION_ID = deriveExtensionIdFromManifestKey(TEST_MANIFEST_KEY)!;
const expectedOrigins = (...ids: string[]): string[] =>
  [...new Set([MINDROOM_CHROME_WEB_STORE_EXTENSION_ID, ...ids])].map(
    (id) => `chrome-extension://${id}/`
  );

const makeTempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindroom-browser-ext-'));
  tempDirs.push(dir);
  return dir;
};

const createFakeHelperApp = (
  root: string,
  layout: 'Resources' | 'Frameworks' | 'none' = 'Resources',
  files: Record<string, string> = {
    'manifest.json': `${JSON.stringify({ manifest_version: 3, name: 'MindRoom Browser Control', key: TEST_MANIFEST_KEY, version: ' 1.2.3 ' })}\n`,
    'background.js': 'console.log("mindroom");\n',
    'icons/icon.png': 'png-bytes',
  }
): { helperPath: string; bundledDir: string | null } => {
  const contentsDir = path.join(root, 'MindRoom Desktop Helper.app', 'Contents');
  const helperPath = path.join(contentsDir, 'MacOS', 'MindRoom Desktop Helper');
  fs.mkdirSync(path.dirname(helperPath), { recursive: true });
  fs.writeFileSync(helperPath, '#!/bin/sh\n', { mode: 0o755 });

  if (layout === 'none') {
    return { helperPath, bundledDir: null };
  }

  const bundledDir = path.join(contentsDir, layout, 'browser-extension');
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(bundledDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }
  return { helperPath, bundledDir };
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.chmodSync(dir, 0o755);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('browserExtensionInstall', () => {
  it('derives the 32-char Chromium a-p extension ID from base64 manifest keys and rejects invalid keys', () => {
    const rawBytes = Buffer.from('test-public-key-bytes');
    const expectedHex = crypto.createHash('sha256').update(rawBytes).digest('hex').slice(0, 32);
    const expectedId = [...expectedHex]
      .map((ch) => String.fromCharCode(97 + parseInt(ch, 16)))
      .join('');

    expect(deriveExtensionIdFromManifestKey(rawBytes.toString('base64'))).toBe(expectedId);
    expect(deriveExtensionIdFromManifestKey(`  ${rawBytes.toString('base64')}\n`)).toBe(expectedId);
    expect(deriveExtensionIdFromManifestKey('')).toBeNull();
    expect(deriveExtensionIdFromManifestKey('not-valid-base64!')).toBeNull();
    expect(deriveExtensionIdFromManifestKey('abc')).toBeNull();
  });

  it('discovers bundled extension in Resources, falls back to Frameworks, and returns null when manifest is missing', () => {
    const root1 = makeTempDir();
    const resHelper = createFakeHelperApp(root1, 'Resources');
    expect(resolveBundledExtensionDir(resHelper.helperPath)).toBe(resHelper.bundledDir);

    const root2 = makeTempDir();
    const fwHelper = createFakeHelperApp(root2, 'Frameworks');
    expect(resolveBundledExtensionDir(fwHelper.helperPath)).toBe(fwHelper.bundledDir);

    // When both exist, Resources takes precedence.
    const bothRoot = makeTempDir();
    const both = createFakeHelperApp(bothRoot, 'Resources');
    const fwDir = path.join(
      path.dirname(both.bundledDir!),
      '..',
      'Frameworks',
      'browser-extension'
    );
    fs.mkdirSync(fwDir, { recursive: true });
    fs.writeFileSync(path.join(fwDir, 'manifest.json'), '{}', 'utf8');
    expect(resolveBundledExtensionDir(both.helperPath)).toBe(both.bundledDir);

    // Directory without manifest.json falls back to null.
    const noManifestRoot = makeTempDir();
    const noManifest = createFakeHelperApp(noManifestRoot, 'Resources', {
      'background.js': 'console.log(1);\n',
    });
    expect(resolveBundledExtensionDir(noManifest.helperPath)).toBeNull();

    const absentRoot = makeTempDir();
    const absent = createFakeHelperApp(absentRoot, 'none');
    expect(resolveBundledExtensionDir(absent.helperPath)).toBeNull();
    expect(resolveBundledExtensionDir('   ')).toBeNull();
  });

  it('resolves per-platform user extension install directory', () => {
    expect(resolveExtensionInstallDir('darwin', '/Users/alice')).toBe(
      path.join('/Users/alice', 'Library', 'Application Support', 'MindRoom', 'browser-extension')
    );
    expect(resolveExtensionInstallDir('linux', '/home/alice')).toBe(
      path.join('/home/alice', '.local', 'share', 'mindroom', 'browser-extension')
    );
  });

  it('syncs extension files recursively, skips unchanged files, deletes stale entries, and sets permissions', () => {
    const root = makeTempDir();
    const sourceDir = path.join(root, 'source');
    const targetDir = path.join(root, 'target');
    fs.mkdirSync(path.join(sourceDir, 'icons'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'manifest.json'), '{"v":1}\n', 'utf8');
    fs.writeFileSync(path.join(sourceDir, 'icons', 'icon.svg'), '<svg/>', 'utf8');

    syncBrowserExtensionFiles(sourceDir, targetDir);

    const manifestTarget = path.join(targetDir, 'manifest.json');
    const iconTarget = path.join(targetDir, 'icons', 'icon.svg');
    expect(fs.readFileSync(manifestTarget, 'utf8')).toBe('{"v":1}\n');
    expect(fs.readFileSync(iconTarget, 'utf8')).toBe('<svg/>');
    expect(fs.statSync(targetDir).mode & 0o777).toBe(0o755);
    expect(fs.statSync(path.join(targetDir, 'icons')).mode & 0o777).toBe(0o755);
    expect(fs.statSync(manifestTarget).mode & 0o777).toBe(0o644);
    expect(fs.statSync(iconTarget).mode & 0o777).toBe(0o644);

    // Backdate mtime to verify unchanged files are not rewritten on subsequent sync.
    const oldTime = new Date(1_700_000_000_000);
    fs.utimesSync(manifestTarget, oldTime, oldTime);
    fs.utimesSync(iconTarget, oldTime, oldTime);
    const beforeManifestMtime = fs.statSync(manifestTarget).mtimeMs;
    const beforeIconMtime = fs.statSync(iconTarget).mtimeMs;

    // Plant stale file and stale directory inside targetDir.
    fs.writeFileSync(path.join(targetDir, 'stale.js'), 'old', 'utf8');
    fs.mkdirSync(path.join(targetDir, 'stale-dir'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'stale-dir', 'old.txt'), 'old', 'utf8');

    // Update one file and leave the other unchanged.
    fs.writeFileSync(path.join(sourceDir, 'manifest.json'), '{"v":2}\n', 'utf8');

    syncBrowserExtensionFiles(sourceDir, targetDir);

    expect(fs.readFileSync(manifestTarget, 'utf8')).toBe('{"v":2}\n');
    expect(fs.statSync(manifestTarget).mtimeMs).toBeGreaterThan(beforeManifestMtime);
    expect(fs.statSync(iconTarget).mtimeMs).toBe(beforeIconMtime);
    expect(fs.existsSync(path.join(targetDir, 'stale.js'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'stale-dir'))).toBe(false);
  });

  it('writes Native Messaging manifests for detected macOS browsers, updates helper path, and preserves existing 0o700 dir permissions', () => {
    const root = makeTempDir();
    const homeDir = path.join(root, 'home');
    const applicationsDir = path.join(root, 'Applications');
    const existingBraveNativeDir = path.join(
      homeDir,
      'Library',
      'Application Support',
      'BraveSoftware',
      'Brave-Browser',
      'NativeMessagingHosts'
    );
    fs.mkdirSync(existingBraveNativeDir, { recursive: true });
    fs.chmodSync(existingBraveNativeDir, 0o700);

    fs.mkdirSync(path.join(homeDir, 'Library', 'Application Support', 'Arc', 'User Data'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(applicationsDir, 'Google Chrome.app'), { recursive: true });
    fs.mkdirSync(path.join(applicationsDir, 'Vivaldi.app'), { recursive: true });

    const helperPathV1 = path.join(root, 'v1', 'MindRoom Desktop Helper');
    const first = writeNativeMessagingManifests(helperPathV1, {
      platform: 'darwin',
      homeDir,
      applicationsDir,
    });

    expect(first.errors).toEqual([]);
    expect(first.installedManifestBrowsers).toEqual(['Brave', 'Chrome', 'Arc', 'Vivaldi']);

    const braveManifestPath = path.join(
      existingBraveNativeDir,
      `${NATIVE_MESSAGING_HOST_NAME}.json`
    );
    const chromeNativeDir = path.join(
      homeDir,
      'Library',
      'Application Support',
      'Google',
      'Chrome',
      'NativeMessagingHosts'
    );
    const chromeManifestPath = path.join(chromeNativeDir, `${NATIVE_MESSAGING_HOST_NAME}.json`);
    const arcManifestPath = path.join(
      homeDir,
      'Library',
      'Application Support',
      'Arc',
      'User Data',
      'NativeMessagingHosts',
      `${NATIVE_MESSAGING_HOST_NAME}.json`
    );
    const edgeManifestPath = path.join(
      homeDir,
      'Library',
      'Application Support',
      'Microsoft Edge',
      'NativeMessagingHosts',
      `${NATIVE_MESSAGING_HOST_NAME}.json`
    );

    expect(fs.existsSync(edgeManifestPath)).toBe(false);
    // Pre-existing 0o700 NativeMessagingHosts directory must NOT be loosened to 0o755.
    expect(fs.statSync(existingBraveNativeDir).mode & 0o777).toBe(0o700);
    // Newly created NativeMessagingHosts directory gets 0o755.
    expect(fs.statSync(chromeNativeDir).mode & 0o777).toBe(0o755);
    expect(fs.statSync(braveManifestPath).mode & 0o777).toBe(0o644);

    const parsedBrave = JSON.parse(fs.readFileSync(braveManifestPath, 'utf8'));
    expect(parsedBrave).toEqual({
      name: NATIVE_MESSAGING_HOST_NAME,
      description: 'MindRoom Desktop Browser Control native messaging host',
      path: path.resolve(helperPathV1),
      type: 'stdio',
      allowed_origins: expectedOrigins(MINDROOM_BROWSER_EXTENSION_ID),
    });
    expect(JSON.parse(fs.readFileSync(chromeManifestPath, 'utf8')).path).toBe(
      path.resolve(helperPathV1)
    );
    expect(JSON.parse(fs.readFileSync(arcManifestPath, 'utf8')).path).toBe(
      path.resolve(helperPathV1)
    );

    // Unchanged path skips rewriting manifest file.
    const oldTime = new Date(1_700_000_000_000);
    fs.utimesSync(braveManifestPath, oldTime, oldTime);
    const beforeMtime = fs.statSync(braveManifestPath).mtimeMs;
    const second = writeNativeMessagingManifests(helperPathV1, {
      platform: 'darwin',
      homeDir,
      applicationsDir,
    });
    expect(second.installedManifestBrowsers).toEqual(['Brave', 'Chrome', 'Arc', 'Vivaldi']);
    expect(fs.statSync(braveManifestPath).mtimeMs).toBe(beforeMtime);

    // Moving the helper path updates all installed manifests automatically.
    const helperPathV2 = path.join(root, 'v2', 'MindRoom Desktop Helper');
    const updated = writeNativeMessagingManifests(helperPathV2, {
      platform: 'darwin',
      homeDir,
      applicationsDir,
    });
    expect(updated.errors).toEqual([]);
    expect(JSON.parse(fs.readFileSync(braveManifestPath, 'utf8')).path).toBe(
      path.resolve(helperPathV2)
    );
    expect(JSON.parse(fs.readFileSync(chromeManifestPath, 'utf8')).path).toBe(
      path.resolve(helperPathV2)
    );
  });

  it('writes Native Messaging manifests for detected Linux browsers and collects partial errors without aborting', () => {
    const root = makeTempDir();
    const homeDir = path.join(root, 'home');
    const chromeFamilyAndVivaldi = [
      'google-chrome',
      'google-chrome-beta',
      'google-chrome-unstable',
      'google-chrome-canary',
      'vivaldi',
    ];
    for (const dir of chromeFamilyAndVivaldi) {
      fs.mkdirSync(path.join(homeDir, '.config', dir), { recursive: true });
    }
    fs.mkdirSync(path.join(homeDir, '.config', 'BraveSoftware', 'Brave-Browser'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(homeDir, '.config', 'microsoft-edge'), { recursive: true });

    // Place a regular file where Chromium expects NativeMessagingHosts directory to force a non-fatal error.
    fs.mkdirSync(path.join(homeDir, '.config', 'chromium'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, '.config', 'chromium', 'NativeMessagingHosts'), 'blocked');

    const helperPath = path.join(root, 'helper', 'MindRoom Desktop Helper');
    const result = writeNativeMessagingManifests(helperPath, {
      platform: 'linux',
      homeDir,
      additionalExtensionIds: [TEST_EXTENSION_ID, MINDROOM_BROWSER_EXTENSION_ID, TEST_EXTENSION_ID],
    });

    expect(result.installedManifestBrowsers).toEqual([
      'Chrome',
      'Chrome Beta',
      'Chrome Dev',
      'Chrome Canary',
      'Brave',
      'Microsoft Edge',
      'Vivaldi',
    ]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/^Chromium:/);

    for (const dir of chromeFamilyAndVivaldi) {
      const manifest = path.join(
        homeDir,
        '.config',
        dir,
        'NativeMessagingHosts',
        `${NATIVE_MESSAGING_HOST_NAME}.json`
      );
      expect(JSON.parse(fs.readFileSync(manifest, 'utf8'))).toEqual({
        name: NATIVE_MESSAGING_HOST_NAME,
        description: 'MindRoom Desktop Browser Control native messaging host',
        path: path.resolve(helperPath),
        type: 'stdio',
        allowed_origins: expectedOrigins(MINDROOM_BROWSER_EXTENSION_ID, TEST_EXTENSION_ID),
      });
    }
  });

  it('allows the Chrome Web Store origin first and the bundled extension origin second by default', () => {
    expect(MINDROOM_CHROME_WEB_STORE_EXTENSION_ID).toBe('fhemaejefdfpeohidegklmbpbnbbinij');
    expect(resolveAllowedExtensionOrigins()).toEqual([
      'chrome-extension://fhemaejefdfpeohidegklmbpbnbbinij/',
      'chrome-extension://jihdpbhkelcipolllkdcioljjlipmjfo/',
    ]);
  });

  it('deduplicates the Chrome Web Store origin when repeated in options', () => {
    expect(
      resolveAllowedExtensionOrigins({
        expectedExtensionId: MINDROOM_CHROME_WEB_STORE_EXTENSION_ID,
      })
    ).toEqual(expectedOrigins());
    expect(
      resolveAllowedExtensionOrigins({
        additionalExtensionIds: [TEST_EXTENSION_ID, MINDROOM_CHROME_WEB_STORE_EXTENSION_ID],
      })
    ).toEqual(expectedOrigins(MINDROOM_BROWSER_EXTENSION_ID, TEST_EXTENSION_ID));
  });

  it('rejects invalid expected or additional IDs before writing any native messaging manifests', () => {
    expect(() => resolveAllowedExtensionOrigins({ expectedExtensionId: 'a'.repeat(31) })).toThrow(
      /Invalid browser extension ID/
    );
    const homeDir = makeTempDir();
    const chromeDir = path.join(homeDir, '.config', 'google-chrome');
    fs.mkdirSync(chromeDir, { recursive: true });
    expect(() =>
      writeNativeMessagingManifests('/helper', {
        platform: 'linux',
        homeDir,
        additionalExtensionIds: [TEST_EXTENSION_ID, 'q'.repeat(32)],
      })
    ).toThrow(/Invalid browser extension ID/);
    expect(fs.readdirSync(chromeDir)).toEqual([]);
  });

  it('does not write Native Messaging manifests when helper is null or does not bundle the extension', () => {
    const root = makeTempDir();
    const homeDir = path.join(root, 'home');
    const applicationsDir = path.join(root, 'Applications');
    fs.mkdirSync(
      path.join(homeDir, 'Library', 'Application Support', 'BraveSoftware', 'Brave-Browser'),
      {
        recursive: true,
      }
    );

    const nullResult = ensureBrowserExtensionInstalled(null, {
      platform: 'darwin',
      homeDir,
      applicationsDir,
    });
    expect(nullResult).toEqual({
      extensionId: MINDROOM_BROWSER_EXTENSION_ID,
      extensionDir: resolveExtensionInstallDir('darwin', homeDir),
      bundledVersion: null,
      installed: false,
      installedManifestBrowsers: [],
      syncError: null,
    });

    const oldHelper = createFakeHelperApp(root, 'none');
    const oldResult = ensureBrowserExtensionInstalled(oldHelper.helperPath, {
      platform: 'darwin',
      homeDir,
      applicationsDir,
    });
    expect(oldResult).toEqual({
      extensionId: MINDROOM_BROWSER_EXTENSION_ID,
      extensionDir: resolveExtensionInstallDir('darwin', homeDir),
      bundledVersion: null,
      installed: false,
      installedManifestBrowsers: [],
      syncError: null,
    });

    const braveManifestPath = path.join(
      homeDir,
      'Library',
      'Application Support',
      'BraveSoftware',
      'Brave-Browser',
      'NativeMessagingHosts',
      `${NATIVE_MESSAGING_HOST_NAME}.json`
    );
    expect(fs.existsSync(braveManifestPath)).toBe(false);
    expect(fs.existsSync(oldResult.extensionDir)).toBe(false);
  });

  it('fails closed with a clear syncError when bundled manifest key is missing, invalid, or mismatched', () => {
    const cases: Array<{ name: string; manifest: string; expectedError: RegExp }> = [
      {
        name: 'missing key',
        manifest: '{"manifest_version":3,"name":"MindRoom"}',
        expectedError: /missing its public "key" field/i,
      },
      {
        name: 'invalid base64',
        manifest: '{"manifest_version":3,"key":"***bad***"}',
        expectedError: /invalid base64 "key" field/i,
      },
      {
        name: 'mismatched key',
        manifest: JSON.stringify({ manifest_version: 3, key: TEST_MANIFEST_KEY }),
        expectedError: new RegExp(`ID mismatch: expected ${MINDROOM_BROWSER_EXTENSION_ID}`),
      },
      {
        name: 'malformed JSON',
        manifest: '{not-json',
        expectedError: /could not be parsed/i,
      },
    ];

    for (const testCase of cases) {
      const root = makeTempDir();
      const homeDir = path.join(root, 'home');
      const applicationsDir = path.join(root, 'Applications');
      fs.mkdirSync(path.join(applicationsDir, 'Brave Browser.app'), { recursive: true });
      const helper = createFakeHelperApp(root, 'Resources', {
        'manifest.json': testCase.manifest,
      });

      const status = ensureBrowserExtensionInstalled(helper.helperPath, {
        platform: 'darwin',
        homeDir,
        applicationsDir,
      });

      expect(status.installed, testCase.name).toBe(false);
      expect(status.bundledVersion, testCase.name).toBeNull();
      expect(status.installedManifestBrowsers, testCase.name).toEqual([]);
      expect(status.syncError, testCase.name).toMatch(testCase.expectedError);
      expect(fs.existsSync(status.extensionDir), testCase.name).toBe(false);
      const braveManifestPath = path.join(
        homeDir,
        'Library',
        'Application Support',
        'BraveSoftware',
        'Brave-Browser',
        'NativeMessagingHosts',
        `${NATIVE_MESSAGING_HOST_NAME}.json`
      );
      expect(fs.existsSync(braveManifestPath), testCase.name).toBe(false);
    }
  });

  it('installs verified extension files and Native Messaging manifests end-to-end when bundled extension matches', () => {
    const root = makeTempDir();
    const homeDir = path.join(root, 'home');
    const applicationsDir = path.join(root, 'Applications');
    fs.mkdirSync(path.join(applicationsDir, 'Brave Browser.app'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, 'Library', 'Application Support', 'Microsoft Edge'), {
      recursive: true,
    });
    // Force a partial manifest failure on Microsoft Edge while Brave succeeds.
    fs.writeFileSync(
      path.join(
        homeDir,
        'Library',
        'Application Support',
        'Microsoft Edge',
        'NativeMessagingHosts'
      ),
      'blocked'
    );

    const helper = createFakeHelperApp(root, 'Resources');
    const status = ensureBrowserExtensionInstalled(helper.helperPath, {
      platform: 'darwin',
      homeDir,
      applicationsDir,
      expectedExtensionId: TEST_EXTENSION_ID,
    });

    expect(status.extensionId).toBe(TEST_EXTENSION_ID);
    expect(status.extensionDir).toBe(resolveExtensionInstallDir('darwin', homeDir));
    expect(status.bundledVersion).toBe('1.2.3');
    expect(status.installed).toBe(true);
    expect(status.installedManifestBrowsers).toEqual(['Brave']);
    expect(status.syncError).toMatch(/^Microsoft Edge:/);
    expect(fs.existsSync(path.join(status.extensionDir, 'manifest.json'))).toBe(true);
    expect(fs.existsSync(path.join(status.extensionDir, 'icons', 'icon.png'))).toBe(true);
  });

  it('inspectBrowserExtensionAvailability reports verified bundle availability without writing files or manifests', () => {
    const root = makeTempDir();
    const homeDir = path.join(root, 'home');
    const applicationsDir = path.join(root, 'Applications');
    fs.mkdirSync(path.join(applicationsDir, 'Brave Browser.app'), { recursive: true });

    const helper = createFakeHelperApp(root, 'Resources');
    const status = inspectBrowserExtensionAvailability(helper.helperPath, {
      platform: 'darwin',
      homeDir,
      applicationsDir,
      expectedExtensionId: TEST_EXTENSION_ID,
    });

    expect(status).toEqual({
      extensionId: TEST_EXTENSION_ID,
      extensionDir: resolveExtensionInstallDir('darwin', homeDir),
      bundledVersion: '1.2.3',
      installed: true,
      installedManifestBrowsers: [],
      syncError: null,
    });
    expect(fs.existsSync(status.extensionDir)).toBe(false);
    const braveManifestPath = path.join(
      homeDir,
      'Library',
      'Application Support',
      'BraveSoftware',
      'Brave-Browser',
      'NativeMessagingHosts',
      `${NATIVE_MESSAGING_HOST_NAME}.json`
    );
    expect(fs.existsSync(braveManifestPath)).toBe(false);
  });

  it.each([undefined, '  ', 42])('reports a null bundled version for %j', (version) => {
    const { helperPath } = createFakeHelperApp(makeTempDir(), 'Resources', {
      'manifest.json': JSON.stringify({ key: TEST_MANIFEST_KEY, version }),
    });
    expect(
      inspectBrowserExtensionAvailability(helperPath, { expectedExtensionId: TEST_EXTENSION_ID })
    ).toMatchObject({
      installed: true,
      bundledVersion: null,
    });
  });

  it('writes the Google Chrome Native Messaging manifest on a Brave-only macOS home and deduplicates when Chrome is also present', () => {
    const root = makeTempDir();
    const homeDir = path.join(root, 'home');
    const applicationsDir = path.join(root, 'Applications');
    fs.mkdirSync(path.join(applicationsDir, 'Brave Browser.app'), { recursive: true });

    const helperPath = path.join(root, 'MindRoom Desktop Helper');
    const braveOnly = writeNativeMessagingManifests(helperPath, {
      platform: 'darwin',
      homeDir,
      applicationsDir,
    });

    expect(braveOnly.errors).toEqual([]);
    expect(braveOnly.installedManifestBrowsers).toEqual(['Brave']);

    const braveManifestPath = path.join(
      homeDir,
      'Library',
      'Application Support',
      'BraveSoftware',
      'Brave-Browser',
      'NativeMessagingHosts',
      `${NATIVE_MESSAGING_HOST_NAME}.json`
    );
    const chromeManifestPath = path.join(
      homeDir,
      'Library',
      'Application Support',
      'Google',
      'Chrome',
      'NativeMessagingHosts',
      `${NATIVE_MESSAGING_HOST_NAME}.json`
    );

    const expectedManifest = {
      name: NATIVE_MESSAGING_HOST_NAME,
      description: 'MindRoom Desktop Browser Control native messaging host',
      path: path.resolve(helperPath),
      type: 'stdio',
      allowed_origins: expectedOrigins(MINDROOM_BROWSER_EXTENSION_ID),
    };
    expect(JSON.parse(fs.readFileSync(braveManifestPath, 'utf8'))).toEqual(expectedManifest);
    expect(JSON.parse(fs.readFileSync(chromeManifestPath, 'utf8'))).toEqual(expectedManifest);

    // When Chrome is also installed, the shared Chrome manifest is written once and both browsers succeed.
    fs.mkdirSync(path.join(applicationsDir, 'Google Chrome.app'), { recursive: true });
    const oldTime = new Date(1_700_000_000_000);
    fs.utimesSync(chromeManifestPath, oldTime, oldTime);
    const beforeMtime = fs.statSync(chromeManifestPath).mtimeMs;

    const both = writeNativeMessagingManifests(helperPath, {
      platform: 'darwin',
      homeDir,
      applicationsDir,
    });
    expect(both.errors).toEqual([]);
    expect(both.installedManifestBrowsers).toEqual(['Brave', 'Chrome']);
    expect(fs.statSync(chromeManifestPath).mtimeMs).toBe(beforeMtime);
  });

  it('rejects a symlinked or non-directory extension install root without modifying the linked target', () => {
    const root = makeTempDir();
    const homeDir = path.join(root, 'home');
    const applicationsDir = path.join(root, 'Applications');
    fs.mkdirSync(path.join(applicationsDir, 'Brave Browser.app'), { recursive: true });

    const unrelatedDir = path.join(root, 'unrelated-user-files');
    fs.mkdirSync(unrelatedDir, { recursive: true });
    const preservedFile = path.join(unrelatedDir, 'keep.txt');
    fs.writeFileSync(preservedFile, 'do not delete', 'utf8');

    const extensionDir = resolveExtensionInstallDir('darwin', homeDir);
    fs.mkdirSync(path.dirname(extensionDir), { recursive: true });
    fs.symlinkSync(unrelatedDir, extensionDir);

    const helper = createFakeHelperApp(root, 'Resources');
    expect(() => syncBrowserExtensionFiles(helper.bundledDir!, extensionDir)).toThrow(
      /Extension install directory must not be a symbolic link/i
    );

    const status = ensureBrowserExtensionInstalled(helper.helperPath, {
      platform: 'darwin',
      homeDir,
      applicationsDir,
      expectedExtensionId: TEST_EXTENSION_ID,
    });
    expect(status.installed).toBe(false);
    expect(status.installedManifestBrowsers).toEqual([]);
    expect(status.syncError).toMatch(/Extension install directory must not be a symbolic link/i);

    // Linked directory contents remain untouched and no extension files or manifests were written.
    expect(fs.readFileSync(preservedFile, 'utf8')).toBe('do not delete');
    expect(fs.existsSync(path.join(unrelatedDir, 'manifest.json'))).toBe(false);
    const braveManifestPath = path.join(
      homeDir,
      'Library',
      'Application Support',
      'BraveSoftware',
      'Brave-Browser',
      'NativeMessagingHosts',
      `${NATIVE_MESSAGING_HOST_NAME}.json`
    );
    expect(fs.existsSync(braveManifestPath)).toBe(false);

    // A regular file at the install root also fails safely.
    const fileRoot = path.join(root, 'regular-file-root');
    fs.writeFileSync(fileRoot, 'not a dir', 'utf8');
    expect(() => syncBrowserExtensionFiles(helper.bundledDir!, fileRoot)).toThrow(
      /Extension install directory is not a directory/i
    );
    expect(fs.readFileSync(fileRoot, 'utf8')).toBe('not a dir');
  });
});
