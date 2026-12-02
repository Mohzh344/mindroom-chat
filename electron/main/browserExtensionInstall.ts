import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MINDROOM_BROWSER_EXTENSION_ID = 'jihdpbhkelcipolllkdcioljjlipmjfo';
export const MINDROOM_CHROME_WEB_STORE_EXTENSION_ID: string | null = null;
export const NATIVE_MESSAGING_HOST_NAME = 'chat.mindroom.browser';

export interface BrowserExtensionInstallStatus {
  extensionId: string;
  extensionDir: string;
  bundledVersion: string | null;
  installed: boolean;
  installedManifestBrowsers: string[];
  syncError: string | null;
}

export interface BrowserExtensionInstallOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  applicationsDir?: string;
  expectedExtensionId?: string;
  additionalExtensionIds?: readonly string[];
}

export interface NativeMessagingManifestSyncResult {
  installedManifestBrowsers: string[];
  errors: string[];
}

type BrowserTargetSpec = readonly [
  name: string,
  segments: readonly string[],
  appBundle?: string,
  extra?: readonly (readonly string[])[],
];

const DARWIN_BROWSER_TARGETS: readonly BrowserTargetSpec[] = [
  // Brave on macOS reads Google/Chrome/NativeMessagingHosts in addition to Brave-Browser.
  ['Brave', ['BraveSoftware', 'Brave-Browser'], 'Brave Browser.app', [['Google', 'Chrome']]],
  ['Chrome', ['Google', 'Chrome'], 'Google Chrome.app'],
  ['Chrome Beta', ['Google', 'Chrome Beta'], 'Google Chrome Beta.app'],
  ['Chrome Canary', ['Google', 'Chrome Canary'], 'Google Chrome Canary.app'],
  ['Chromium', ['Chromium'], 'Chromium.app'],
  ['Microsoft Edge', ['Microsoft Edge'], 'Microsoft Edge.app'],
  ['Arc', ['Arc', 'User Data'], 'Arc.app'],
  ['Vivaldi', ['Vivaldi'], 'Vivaldi.app'],
];

const LINUX_BROWSER_TARGETS: readonly BrowserTargetSpec[] = [
  ['Chrome', ['google-chrome']],
  ['Chrome Beta', ['google-chrome-beta']],
  ['Chrome Dev', ['google-chrome-unstable']],
  ['Chrome Canary', ['google-chrome-canary']],
  ['Chromium', ['chromium']],
  ['Brave', ['BraveSoftware', 'Brave-Browser']],
  ['Microsoft Edge', ['microsoft-edge']],
  ['Vivaldi', ['vivaldi']],
];

export const isValidExtensionId = (id: string): boolean => /^[a-p]{32}$/.test(id);

export const resolveAllowedExtensionOrigins = (
  options: BrowserExtensionInstallOptions = {}
): string[] => {
  const ids = [
    ...(MINDROOM_CHROME_WEB_STORE_EXTENSION_ID === null
      ? []
      : [MINDROOM_CHROME_WEB_STORE_EXTENSION_ID]),
    options.expectedExtensionId ?? MINDROOM_BROWSER_EXTENSION_ID,
    ...(options.additionalExtensionIds ?? []),
  ];
  return [...new Set(ids)].map((id) => {
    if (!isValidExtensionId(id)) throw new Error(`Invalid browser extension ID: ${id}`);
    return `chrome-extension://${id}/`;
  });
};

const formatError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isRegularFile = (filePath: string): boolean => {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
};

/** Derives a 32-char Chromium extension ID (a-p) from a base64 manifest.json "key" value. */
export const deriveExtensionIdFromManifestKey = (manifestKey: string): string | null => {
  const normalized = manifestKey.replace(/\s+/g, '');
  if (!normalized || normalized.length % 4 !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(normalized)) {
    return null;
  }
  const keyBytes = Buffer.from(normalized, 'base64');
  if (keyBytes.length === 0) return null;
  const hex = crypto.createHash('sha256').update(keyBytes).digest('hex').slice(0, 32);
  return [...hex].map((ch) => String.fromCharCode(97 + parseInt(ch, 16))).join('');
};

const verifyBundledExtensionManifest = (
  bundledDir: string,
  expectedId: string
): Pick<BrowserExtensionInstallStatus, 'bundledVersion' | 'syncError'> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(bundledDir, 'manifest.json'), 'utf8'));
  } catch (error) {
    return {
      bundledVersion: null,
      syncError: `Bundled extension manifest.json could not be parsed: ${formatError(error)}`,
    };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      bundledVersion: null,
      syncError: 'Bundled extension manifest.json is not a JSON object.',
    };
  }
  const { key: rawKey, version } = parsed as Record<string, unknown>;
  const bundledVersion = typeof version === 'string' ? version.trim() || null : null;
  if (typeof rawKey !== 'string' || !rawKey.trim()) {
    return {
      bundledVersion,
      syncError: 'Bundled extension manifest.json is missing its public "key" field.',
    };
  }
  const derivedId = deriveExtensionIdFromManifestKey(rawKey);
  if (!derivedId) {
    return {
      bundledVersion,
      syncError: 'Bundled extension manifest.json has an invalid base64 "key" field.',
    };
  }
  if (derivedId !== expectedId) {
    return {
      bundledVersion,
      syncError: `Bundled extension ID mismatch: expected ${expectedId}, got ${derivedId}.`,
    };
  }
  return { bundledVersion, syncError: null };
};

/** Creates dirPath recursively, applying mode only to directories newly created by this call. */
const ensureDirMode = (dirPath: string, mode: number): void => {
  const created = fs.mkdirSync(dirPath, { recursive: true, mode });
  if (created === undefined) return;
  const createdRoot = path.resolve(created);
  for (let current = path.resolve(dirPath); ; current = path.dirname(current)) {
    if ((fs.statSync(current).mode & 0o777) !== mode) fs.chmodSync(current, mode);
    if (current === createdRoot || path.dirname(current) === current) break;
  }
};

const writeFileAtomicIfChanged = (targetPath: string, contents: Buffer, mode = 0o644): boolean => {
  let existingStat: fs.Stats | null = null;
  try {
    existingStat = fs.lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (existingStat && !existingStat.isFile()) {
    fs.rmSync(targetPath, { recursive: true, force: true });
    existingStat = null;
  }
  if (existingStat && fs.readFileSync(targetPath).equals(contents)) {
    if ((existingStat.mode & 0o777) !== mode) fs.chmodSync(targetPath, mode);
    return false;
  }
  const tmpPath = path.join(
    path.dirname(targetPath),
    `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, contents, { mode });
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failure for a partial temp file.
    }
    throw error;
  }
  return true;
};

/** Locates the bundled browser-extension directory beside a helper executable, or null if absent. */
export const resolveBundledExtensionDir = (helperExecutablePath: string): string | null => {
  const trimmed = helperExecutablePath.trim();
  if (!trimmed) return null;
  const contentsDir = path.resolve(path.dirname(trimmed), '..');
  for (const subdir of ['Resources', 'Frameworks'] as const) {
    const candidate = path.join(contentsDir, subdir, 'browser-extension');
    if (isRegularFile(path.join(candidate, 'manifest.json'))) return candidate;
  }
  return null;
};

/** Returns the per-user install directory for unpacked MindRoom browser extension files. */
export const resolveExtensionInstallDir = (
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir()
): string =>
  platform === 'darwin'
    ? path.join(homeDir, 'Library', 'Application Support', 'MindRoom', 'browser-extension')
    : path.join(homeDir, '.local', 'share', 'mindroom', 'browser-extension');

/** Mirrors sourceDir into targetDir, skipping unchanged files, removing stale entries, and normalizing modes. */
export const syncBrowserExtensionFiles = (sourceDir: string, targetDir: string): void => {
  const resolvedTargetDir = path.resolve(targetDir);
  let targetStat: fs.Stats | null = null;
  try {
    targetStat = fs.lstatSync(resolvedTargetDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (targetStat?.isSymbolicLink()) {
    throw new Error(
      `Extension install directory must not be a symbolic link: ${resolvedTargetDir}`
    );
  }
  if (targetStat && !targetStat.isDirectory()) {
    throw new Error(`Extension install directory is not a directory: ${resolvedTargetDir}`);
  }
  ensureDirMode(resolvedTargetDir, 0o755);
  const expectedNames = new Set<string>();
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(resolvedTargetDir, entry.name);
    if (entry.isDirectory()) {
      expectedNames.add(entry.name);
      try {
        if (!fs.lstatSync(targetPath).isDirectory()) {
          fs.rmSync(targetPath, { recursive: true, force: true });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      syncBrowserExtensionFiles(sourcePath, targetPath);
    } else if (entry.isFile()) {
      expectedNames.add(entry.name);
      writeFileAtomicIfChanged(targetPath, fs.readFileSync(sourcePath), 0o644);
    }
  }
  for (const existing of fs.readdirSync(resolvedTargetDir, { withFileTypes: true })) {
    if (!expectedNames.has(existing.name)) {
      fs.rmSync(path.join(resolvedTargetDir, existing.name), { recursive: true, force: true });
    }
  }
};

const getBrowserTargets = (platform: NodeJS.Platform, homeDir: string) => {
  const isDarwin = platform === 'darwin';
  const specs = isDarwin
    ? DARWIN_BROWSER_TARGETS
    : platform === 'linux'
      ? LINUX_BROWSER_TARGETS
      : [];
  const base = path.join(homeDir, isDarwin ? 'Library/Application Support' : '.config');
  const nmDir = (parts: readonly string[]) => path.join(base, ...parts, 'NativeMessagingHosts');
  return specs.map(([name, segs, appBundle, extra]) => ({
    name,
    primaryDir: nmDir(segs),
    extraDirs: (extra ?? []).map(nmDir),
    appBundle,
  }));
};

/** Writes Native Messaging manifests atomically for detected Chromium browsers without aborting on per-browser errors. */
export const writeNativeMessagingManifests = (
  helperExecutablePath: string,
  options: BrowserExtensionInstallOptions = {}
): NativeMessagingManifestSyncResult => {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const applicationsDir = options.applicationsDir ?? '/Applications';
  const manifestBytes = Buffer.from(
    `${JSON.stringify({ name: NATIVE_MESSAGING_HOST_NAME, description: 'MindRoom Desktop Browser Control native messaging host', path: path.resolve(helperExecutablePath), type: 'stdio', allowed_origins: resolveAllowedExtensionOrigins(options) }, null, 2)}\n`,
    'utf8'
  );
  const installedManifestBrowsers: string[] = [];
  const errors: string[] = [];
  const dirResults = new Map<string, boolean>();
  const syncManifestDir = (dir: string, label: string): boolean => {
    const cached = dirResults.get(dir);
    if (cached !== undefined) return cached;
    try {
      ensureDirMode(dir, 0o755);
      writeFileAtomicIfChanged(path.join(dir, `${NATIVE_MESSAGING_HOST_NAME}.json`), manifestBytes);
      dirResults.set(dir, true);
      return true;
    } catch (error) {
      errors.push(`${label}: ${formatError(error)}`);
      dirResults.set(dir, false);
      return false;
    }
  };
  const detectedTargets = getBrowserTargets(platform, homeDir).filter(
    ({ primaryDir, appBundle }) =>
      fs.existsSync(path.dirname(primaryDir)) ||
      (platform === 'darwin' &&
        appBundle !== undefined &&
        (fs.existsSync(path.join(applicationsDir, appBundle)) ||
          fs.existsSync(path.join(homeDir, 'Applications', appBundle))))
  );
  for (const { name, primaryDir, extraDirs } of detectedTargets) {
    if ([primaryDir, ...extraDirs].map((dir) => syncManifestDir(dir, name)).every(Boolean)) {
      installedManifestBrowsers.push(name);
    }
  }
  return { installedManifestBrowsers, errors };
};

const inspectBundledExtension = (
  helperPath: string | null,
  options: BrowserExtensionInstallOptions = {}
): { status: BrowserExtensionInstallStatus; bundledDir: string | null } => {
  const extensionId = options.expectedExtensionId ?? MINDROOM_BROWSER_EXTENSION_ID;
  const extensionDir = resolveExtensionInstallDir(options.platform, options.homeDir);
  const bundledDir = helperPath ? resolveBundledExtensionDir(helperPath) : null;
  const { bundledVersion, syncError } = bundledDir
    ? verifyBundledExtensionManifest(bundledDir, extensionId)
    : { bundledVersion: null, syncError: null };
  const installed = bundledDir !== null && syncError === null;
  return {
    status: {
      extensionId,
      extensionDir,
      bundledVersion,
      installed,
      installedManifestBrowsers: [],
      syncError,
    },
    bundledDir: installed ? bundledDir : null,
  };
};

/** Read-only check for whether the helper bundles a verified extension without writing to disk. */
export const inspectBrowserExtensionAvailability = (
  helperExecutablePath: string | null,
  options: BrowserExtensionInstallOptions = {}
): BrowserExtensionInstallStatus => inspectBundledExtension(helperExecutablePath, options).status;

/** Syncs bundled extension assets and Native Messaging manifests when verified; fails closed on key mismatch. */
export const ensureBrowserExtensionInstalled = (
  helperExecutablePath: string | null,
  options: BrowserExtensionInstallOptions = {}
): BrowserExtensionInstallStatus => {
  const { status, bundledDir } = inspectBundledExtension(helperExecutablePath, options);
  if (!bundledDir || !helperExecutablePath) return status;
  try {
    syncBrowserExtensionFiles(bundledDir, status.extensionDir);
  } catch (error) {
    return { ...status, installed: false, syncError: formatError(error) };
  }
  const { installedManifestBrowsers, errors } = writeNativeMessagingManifests(
    helperExecutablePath,
    options
  );
  return { ...status, installedManifestBrowsers, syncError: errors.join('; ') || null };
};
