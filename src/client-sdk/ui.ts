// `@mindroom/client-sdk/ui`, the client SDK's subpath for plugins whose menus, dialogs, pop-outs,
// rows and text should look like the app's (docs/client-plugins.md "ui"): the app's own
// components, with the app's props, which keep the app's theme, glass and reading direction, text
// as the app renders it, and for a surface a plugin draws itself the app's theme kind, its screen
// size, its PDF frame, the motion of the room's side panels and the mark that keeps its pinches,
// with the hook that hands them to it.
// Like `/core` it only grows, and each addition raises CLIENT_PLUGIN_API_VERSION in
// scripts/client-plugins.mjs.
import { useMemo, useSyncExternalStore } from 'react';
import type { Room } from 'matrix-js-sdk';
import { useOptionalClientConfig } from '../app/config/useClientConfig';
import { replaceMatrixUserIdsWithDisplayNames as replaceInApp } from '../app/event-store/threads/threadMessagePreview';
import { renderLiveMarkdown, useLiveMarkdownReady } from '../app/messages/live/liveMarkdown';
import { sanitizeCustomHtml } from '../app/rich-text/sanitize';
import { subscribeAppliedTheme } from '../app/theme/appliedTheme';
import { ThemeKind } from '../app/theme/useTheme';

export { Dialog, Header, IconButton, Menu } from '../app/ui/glass/GlassPrimitives';
export { PopOut } from '../app/ui/directional';
export { IconTooltip } from '../app/ui/IconTooltip';
export { MenuEntry, MenuGroup } from '../app/ui/MenuEntry';
export { NavButton, NavItem, NavItemContent } from '../app/ui/nav/NavItem';
// The app's `Mobile`, `Tablet` or `Desktop`, as it lays out, rendered again when that changes.
export { useScreenSizeContext as useScreenSize } from '../app/lib/hooks/useScreenSize';
export { pdfFrameUrl } from '../app/messages/viewers/pdfFrame';
// The attribute that marks an element whose pinches are its own, which the app's page zoom leaves
// to it, the one that marks chrome inside it whose pinches stay the app's, and the hook that marks
// one and hands it those pinches, with their scale and centre.
export {
  PINCH_CHROME_ATTRIBUTE,
  PINCH_SURFACE_ATTRIBUTE,
  usePinchSurface,
} from '../app/theme/usePinchToZoom';
export type { SurfacePinch } from '../app/theme/usePinchToZoom';
// A side panel that draws its own frame moves in and out as the room's panels do: its phase in the
// room's panel place, which waits for it once it registers, and the room's motion of a panel's width.
export { animatePanel, usePanelPresence } from '../app/ui/panels/panelPresence';
export type {
  PanelMotion,
  PanelPhase,
  PanelPresence,
  PanelRegistration,
  PanelSize,
} from '../app/ui/panels/panelPresence';

// The kind of the theme on the page, which the app marks on the root element as it applies one.
const appliedThemeKind = (): ThemeKind =>
  document.documentElement.dataset.themeKind === ThemeKind.Dark ? ThemeKind.Dark : ThemeKind.Light;

/**
 * `light` or `dark`, as the app applies its theme, the person's choice or the system's, rendered
 * again once another kind is on the page.
 */
export const useThemeKind = (): ThemeKind =>
  useSyncExternalStore(subscribeAppliedTheme, appliedThemeKind);

/** `html` with only what the app keeps of a message's HTML, under the app's default policy. */
export const sanitizeHtml = (html: string): string => sanitizeCustomHtml(html);

/**
 * The sanitized HTML of `markdown` as the app renders an agent's reply, or undefined until the
 * Markdown renderer has loaded; it starts loading it and renders again once it has.
 * Images keep only `mxc://` sources unless `options.imageSource` is given: the plugin's own mapping
 * then decides which other images load, and from where, by returning an absolute `https:` URL
 * without credentials for an image's source, or undefined to drop the image.
 * When `options.commonMarkHtml` is true, line-start raw HTML follows CommonMark before
 * sanitization: HTML comments, declarations, processing instructions, and disallowed tags are
 * parsed as HTML and stripped or discarded by the sanitizer rather than escaped as literal text
 * (while raw HTML inside code remains literal), and an unclosed HTML comment or line-start tag
 * block runs per CommonMark rules.
 */
export const useMarkdownHtml = (
  markdown: string,
  options?: {
    imageSource?: (src: string) => string | undefined;
    commonMarkHtml?: boolean;
  }
): string | undefined => {
  const ready = useLiveMarkdownReady();
  // The deployment's link schemes, which the timeline allows in an agent's reply too.
  const schemes = useOptionalClientConfig()?.messageRendering?.additionalAllowedUriSchemes;
  const imageSource = options?.imageSource;
  const commonMarkHtml = options?.commonMarkHtml;
  return useMemo(() => {
    const html = ready ? renderLiveMarkdown(markdown, { commonMarkHtml }) : undefined;
    return html === undefined
      ? undefined
      : sanitizeCustomHtml(html, { additionalAllowedUriSchemes: schemes, imageSource });
  }, [ready, markdown, schemes, imageSource, commonMarkHtml]);
};

// Sanitized HTML drawn as the timeline draws an agent's reply, wide tables in their scroll box.
export { MarkdownContent } from './internal/MarkdownContent';

/**
 * `text` with each Matrix user ID of a member of `room` replaced by their name there, also before
 * trailing punctuation, as the app's thread previews show it; other IDs stay.
 */
export const replaceMatrixUserIdsWithDisplayNames = (room: Room, text: string): string =>
  replaceInApp(room, text);
