import { useEffect, useRef } from 'react';
import { isBundledApp } from '../lib/nativeShell';
import { useComputerApiUrls } from '../computer/useComputerApiUrl';
import { linkTextMisleads } from '../rich-text/linkDestination';
import { connectionsPortalPathname } from './openConnections';
import { useOpenConnectionsPortal } from './useOpenConnectionsPortal';

const AGENT_LINK_PATH = /^\/api\/oauth\/[^/]+\/(authorize|reset)$/;
const LINK_TOKEN = { authorize: 'connect_token', reset: 'reset_token' } as const;
const PERSONAL_SCOPES = new Set(['user', 'user_agent']);

/**
 * Match query-free Connections portal links and personal connect/reset links on a known backend.
 * Shared links need no sign-in; other OAuth links use the dashboard login.
 */
export function agentLinkTarget(
  href: string,
  backendUrls: string[]
): { backendUrl: string; next?: string; portalPath?: string } | undefined {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return undefined;
  }
  const portalPathname = connectionsPortalPathname(url);
  const action = AGENT_LINK_PATH.exec(url.pathname)?.[1] as keyof typeof LINK_TOKEN | undefined;
  const isPersonalOAuthLink =
    action !== undefined &&
    Boolean(url.searchParams.get(LINK_TOKEN[action])) &&
    PERSONAL_SCOPES.has(url.searchParams.get('execution_scope') ?? '');
  if (!portalPathname && !isPersonalOAuthLink) return undefined;
  const backendUrl = backendUrls.find((backend) => new URL(backend).origin === url.origin);
  if (!backendUrl) return undefined;
  return portalPathname
    ? { backendUrl, portalPath: `${portalPathname}${url.hash}` }
    : { backendUrl, next: `${url.pathname}${url.search}` };
}

/**
 * Open Connections portal links and personal connect/reset links signed in as the Chat user.
 * Leave modified clicks, non-primary clicks, and unmatched links to the browser.
 */
export function AgentConnectLinkFeature() {
  const { urls, discovered } = useComputerApiUrls();
  const openPortal = useOpenConnectionsPortal(discovered);
  const latest = useRef({ urls, openPortal });
  latest.current = { urls, openPortal };

  useEffect(() => {
    // The native shells have no pop-up window to hand a token to.
    if (isBundledApp()) return undefined;
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const target = agentLinkTarget(anchor.href, latest.current.urls);
      if (!target) return;
      // Leave misleading links to CheckedMessageLink's confirmation dialog.
      if (linkTextMisleads(anchor.textContent ?? '', anchor.href)) return;
      const { backendUrl, ...options } = target;
      // A blocked window leaves the click to the browser, which opens the link itself.
      if (latest.current.openPortal(backendUrl, options) === 'opened') {
        event.preventDefault();
      }
    };
    // Capture runs before message renderers, which may stop the click from bubbling.
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, []);

  return null;
}
