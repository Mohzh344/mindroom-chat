#!/usr/bin/env node
// @ts-check
// Update scripts/desktop-helper-pin.json to a validated MindRoom Desktop Helper release.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readHelperPin } from './fetch-desktop-helper.mjs';

export const DEFAULT_PIN_PATH = 'scripts/desktop-helper-pin.json';
export const RELEASE_TAG_RE = /^v(\d{4})\.(\d{1,2})\.(\d+)$/;
const VERSION_RE = /^\d{4}\.\d{1,2}\.\d+$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;
export const PENDING_SHA256 = '0'.repeat(64);
export const ASSET_RE = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]*\.tar\.gz$/;

/** @param {unknown} ok @param {string} message */
const check = (ok, message) => {
  if (!ok) throw new Error(message);
};

/**
 * Parse a CalVer release tag (`vYYYY.M.N`) into numeric `[year, month, patch]`.
 * @param {string} tag
 * @returns {[number, number, number]}
 */
export function parseCalVerTag(tag) {
  const match = RELEASE_TAG_RE.exec(tag);
  check(
    match !== null,
    `Invalid release tag '${tag}': expected vYYYY.M.N (for example v2026.11.750).`
  );
  const parts = /** @type {RegExpExecArray} */ (match);
  return [Number(parts[1]), Number(parts[2]), Number(parts[3])];
}

/**
 * Compare two CalVer tags (`vYYYY.M.N`) numerically by `(year, month, patch)`.
 * @param {string} left
 * @param {string} right
 * @returns {-1 | 0 | 1}
 */
export function compareCalVerTags(left, right) {
  const [ay, am, ap] = parseCalVerTag(left);
  const [by, bm, bp] = parseCalVerTag(right);
  if (ay !== by) return ay < by ? -1 : 1;
  if (am !== bm) return am < bm ? -1 : 1;
  if (ap !== bp) return ap < bp ? -1 : 1;
  return 0;
}

/**
 * Validate and normalize a MindRoom release tag or version to `vYYYY.M.N`.
 * @param {{ tag?: string; version?: string }} input
 */
export function normalizeReleaseTag({ tag, version } = {}) {
  const rawTag = typeof tag === 'string' ? tag.trim() : '';
  const rawVersion = typeof version === 'string' ? version.trim() : '';
  check(rawTag || rawVersion, 'Missing required desktop helper release tag or version.');

  let fromTag = '';
  if (rawTag) {
    check(
      RELEASE_TAG_RE.test(rawTag),
      `Invalid release tag '${rawTag}': expected vYYYY.M.N (for example v2026.11.750).`
    );
    fromTag = rawTag;
  }

  let fromVersion = '';
  if (rawVersion) {
    if (RELEASE_TAG_RE.test(rawVersion)) {
      fromVersion = rawVersion;
    } else if (VERSION_RE.test(rawVersion)) {
      fromVersion = `v${rawVersion}`;
    } else {
      throw new Error(`Invalid release version '${rawVersion}': expected YYYY.M.N or vYYYY.M.N.`);
    }
  }

  if (fromTag && fromVersion) {
    check(
      fromTag === fromVersion,
      `Conflicting release tag '${fromTag}' and version '${rawVersion}'.`
    );
  }
  return fromTag || fromVersion;
}

/** @param {unknown} sha256 */
export function validateSha256(sha256) {
  const normalized = typeof sha256 === 'string' ? sha256.trim() : '';
  check(
    SHA256_RE.test(normalized),
    `Invalid sha256 '${String(sha256 ?? '')}': expected 64 lowercase hex characters.`
  );
  check(
    normalized !== PENDING_SHA256,
    'Desktop helper sha256 must not be the all-zeros pending sentinel.'
  );
  return normalized;
}

/** @param {{ repo: string; tag: string; asset: string }} pin */
export function buildReleaseAssetUrl({ repo, tag, asset }) {
  return `https://github.com/${repo}/releases/download/${tag}/${asset}`;
}

/**
 * Download the release asset and confirm its SHA-256 matches the expected digest.
 * @param {{
 *   repo: string;
 *   tag: string;
 *   asset: string;
 *   sha256: string;
 *   fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
 * }} options
 */
export async function verifyReleaseAsset({ repo, tag, asset, sha256, fetchImpl = fetch }) {
  const expected = validateSha256(sha256);
  const url = buildReleaseAssetUrl({ repo, tag, asset });
  const response = await fetchImpl(url, {
    headers: { Accept: 'application/octet-stream' },
    redirect: 'follow',
  });
  check(response.ok, `Failed to verify release asset ${url}: HTTP ${response.status}`);

  const hash = createHash('sha256');
  if (response.body) {
    for await (const chunk of response.body) {
      hash.update(chunk);
    }
  } else {
    hash.update(Buffer.from(await response.arrayBuffer()));
  }
  const actual = hash.digest('hex');
  check(actual === expected, `SHA-256 mismatch for ${url}: expected ${expected}, got ${actual}`);
  return { url, sha256: actual };
}

/**
 * Update scripts/desktop-helper-pin.json if the target tag, sha256, or asset advances the pin.
 * @param {{
 *   pinPath?: string;
 *   tag?: string;
 *   version?: string;
 *   sha256: string;
 *   asset?: string;
 *   verifyAsset?: boolean;
 *   dryRun?: boolean;
 *   fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
 * }} options
 */
export async function bumpDesktopHelperPin({
  pinPath = DEFAULT_PIN_PATH,
  tag,
  version,
  sha256,
  asset,
  verifyAsset = false,
  dryRun = false,
  fetchImpl = fetch,
}) {
  const nextTag = normalizeReleaseTag({ tag, version });
  const nextSha256 = validateSha256(sha256);
  const current = readHelperPin(pinPath);

  const trimmedAsset = typeof asset === 'string' ? asset.trim() : '';
  if (trimmedAsset) {
    check(ASSET_RE.test(trimmedAsset), `Invalid release asset filename '${trimmedAsset}'.`);
  }

  if (RELEASE_TAG_RE.test(current.tag) && compareCalVerTags(nextTag, current.tag) < 0) {
    return {
      changed: false,
      reason: 'older_than_current',
      message: `Incoming tag ${nextTag} is older than current pin ${current.tag}; skipping downgrade.`,
      previousTag: current.tag,
      previousSha256: current.sha256,
      pin: current,
      url: buildReleaseAssetUrl(current),
    };
  }

  const nextAsset = trimmedAsset || current.asset;
  const nextPin = {
    repo: current.repo,
    tag: nextTag,
    asset: nextAsset,
    sha256: nextSha256,
    bundleId: current.bundleId,
    teamId: current.teamId,
  };

  const changed =
    current.tag !== nextPin.tag ||
    current.sha256 !== nextPin.sha256 ||
    current.asset !== nextPin.asset;

  if (verifyAsset) {
    await verifyReleaseAsset({
      repo: nextPin.repo,
      tag: nextPin.tag,
      asset: nextPin.asset,
      sha256: nextPin.sha256,
      fetchImpl,
    });
  }

  if (changed && !dryRun) {
    const resolvedPin = path.resolve(pinPath);
    const tempPath = path.join(
      path.dirname(resolvedPin),
      `.${path.basename(resolvedPin)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    );
    try {
      fs.writeFileSync(tempPath, `${JSON.stringify(nextPin, null, 2)}\n`, 'utf8');
      fs.renameSync(tempPath, resolvedPin);
    } catch (error) {
      fs.rmSync(tempPath, { force: true });
      throw error;
    }
    readHelperPin(resolvedPin);
  }

  return {
    changed,
    reason: changed ? 'updated' : 'already_current',
    message: changed
      ? `Updated desktop helper pin from ${current.tag} to ${nextPin.tag}.`
      : `Desktop helper pin is already up to date at ${current.tag}.`,
    previousTag: current.tag,
    previousSha256: current.sha256,
    pin: nextPin,
    url: buildReleaseAssetUrl(nextPin),
  };
}

if (
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1])
) {
  const { values } = parseArgs({
    options: {
      pin: { type: 'string' },
      tag: { type: 'string' },
      version: { type: 'string' },
      sha256: { type: 'string' },
      asset: { type: 'string' },
      'verify-asset': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  const result = await bumpDesktopHelperPin({
    pinPath: values.pin ?? DEFAULT_PIN_PATH,
    tag: values.tag,
    version: values.version,
    sha256: values.sha256 ?? '',
    asset: values.asset,
    verifyAsset: Boolean(values['verify-asset']),
    dryRun: Boolean(values['dry-run']),
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
