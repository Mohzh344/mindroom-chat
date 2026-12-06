// @ts-check
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { CANVAS_LIBRARY_DIR } from '../scripts/canvas-libraries.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const distDir = path.join(root, 'dist');
const shellDir = path.join(root, 'build/electron');

const CANVAS_FRAME_HTML = [
  '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="robots" content="noindex"><title>Canvas</title></head><body><script>',
  "(() => { if (window.parent === window) return; const origin = 'capacitor://localhost';",
  "const onMessage = (e) => { if (e.source !== window.parent || e.origin !== origin || typeof e.data !== 'string') return;",
  "window.removeEventListener('message', onMessage); document.open(); document.write(e.data); document.close(); };",
  "window.addEventListener('message', onMessage);",
  "window.addEventListener('load', () => window.parent.postMessage('canvas-frame-ready', origin), { once: true }); })();",
  '</script></body></html>',
].join('\n');

/** @type {esbuild.BuildOptions} */
const bundleOptions = {
  outdir: shellDir,
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  target: 'node22',
  external: ['electron'],
  define: {
    __MINDROOM_CANVAS_LIBRARIES__: JSON.stringify(CANVAS_LIBRARY_DIR),
  },
  sourcemap: true,
};
await esbuild.build({
  ...bundleOptions,
  entryPoints: {
    main: path.join(root, 'electron/main/index.ts'),
    preload: path.join(root, 'electron/preload.ts'),
  },
  format: 'cjs',
});

// Do not package obsolete HUD files left in the output directory by an earlier build.
for (const file of [
  'hudPreload.cjs',
  'hudPreload.cjs.map',
  'desktop-hud-mark-base.svg',
  'desktop-hud-mark-core.svg',
]) {
  fs.rmSync(path.join(shellDir, file), { force: true });
}

fs.copyFileSync(
  path.join(root, 'ios/App/App/Assets.xcassets/AppIcon.appiconset/Icon-Mac-512x512@2x.png'),
  path.join(shellDir, 'icon.png')
);

if (!fs.existsSync(distDir)) {
  throw new Error(`Missing built web bundle at ${distDir}: run \`npm run build:ios\` first`);
}
fs.writeFileSync(path.join(distDir, 'canvas-frame.html'), CANVAS_FRAME_HTML, 'utf8');

if (process.platform === 'darwin') {
  /**
   * @param {string} output
   * @param {string} script
   * @param {string[]} inputs
   * @param {string[]} args
   */
  const buildWhenStale = (output, script, inputs, args = []) => {
    const out = path.join(shellDir, output);
    const outMtime = fs.existsSync(out) ? fs.statSync(out).mtimeMs : 0;
    const stale = [...inputs, script]
      .map((file) => path.join(root, file))
      .some((file) => !fs.existsSync(file) || fs.statSync(file).mtimeMs > outMtime);
    if (stale)
      execFileSync('bash', [path.join(root, script), ...args], { cwd: root, stdio: 'inherit' });
  };
  if (process.env.MINDROOM_SKIP_TRACKPAD_ADDON_BUILD !== '1') {
    buildWhenStale('mindroom-trackpad-swipe.node', 'scripts/build-trackpad-swipe-addon.sh', [
      'electron/native/trackpad_swipe.mm',
      'node_modules/node-api-headers/include/node_api.h',
    ]);
  }
  if (process.env.MINDROOM_SKIP_CONTROL_HUD_BUILD !== '1') {
    buildWhenStale('mindroom-control-hud', 'scripts/build-control-hud.sh', [
      'electron/native/control_hud.swift',
      'electron/native/control-hud-Info.plist',
      'scripts/build-macos-swift-helper.sh',
    ]);
  }
  const screenshotHelper = 'mindroom-screenshot-helper';
  // Keep dev builds that already opted into Quick Capture compatible with its native CLI.
  if (fs.existsSync(path.join(shellDir, screenshotHelper))) {
    const source = 'electron/native/helper.swift';
    buildWhenStale(
      screenshotHelper,
      'scripts/build-macos-swift-helper.sh',
      [source],
      [path.join(shellDir, screenshotHelper), source]
    );
  }
}
