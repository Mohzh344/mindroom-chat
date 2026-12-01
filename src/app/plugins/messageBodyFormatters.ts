import type { ClientConfig } from '../config/useClientConfig';
import type { PluginEvent } from './messageRenderers';
import { trustsMessageSender } from './messageSenderTrust';
import { isPluginEnabled, usePluginClientConfig } from './pluginConfig';
import { registeredPlugins } from './registry';

export { isMessageBodyFormatter } from './registry';

export type MessageBodyFormatter = {
  /** Pure and synchronous; returns fallback HTML for `event`, or undefined to leave it plain. */
  format: (event: PluginEvent) => string | undefined;
  /**
   * Whose messages it may format: `agent` (the default) a MindRoom agent on the viewer's
   * homeserver, `server` anyone on the viewer's homeserver.
   */
  trust?: 'agent' | 'server';
};

const failedFormatters = new Set<string>();

const logFailure = (tag: string, cause: unknown): void => {
  if (failedFormatters.has(tag)) return;
  failedFormatters.add(tag);
  // eslint-disable-next-line no-console
  console.error(`[plugin ${tag}] a message body formatter failed; core renders it`, cause);
};

/** The first fallback HTML from an enabled plugin in build order, before core sanitizes it. */
export const formatMessageBody = (
  config: ClientConfig | undefined,
  event: PluginEvent | undefined,
  viewerId: string | undefined
): string | undefined => {
  if (!event || !viewerId) return undefined;
  const { body, format, formatted_body: formattedBody } = event.content;
  if (typeof body !== 'string' || body.length === 0) return undefined;
  if (
    format === 'org.matrix.custom.html' &&
    typeof formattedBody === 'string' &&
    formattedBody.length > 0
  ) {
    return undefined;
  }

  for (const { id, tag, messageBodyFormatters } of registeredPlugins) {
    if (!isPluginEnabled(config, id)) continue;
    for (const formatter of messageBodyFormatters) {
      if (!trustsMessageSender(formatter.trust, event.sender, viewerId)) continue;
      try {
        const html: unknown = formatter.format(event);
        if (typeof html === 'string') {
          if (html.length > 0) return html;
        } else if (html !== undefined) {
          logFailure(tag, html);
        }
      } catch (error) {
        logFailure(tag, error);
      }
    }
  }
  return undefined;
};

export const useMessageBodyFormatter = (
  event: PluginEvent | undefined,
  viewerId: string | undefined
): string | undefined => formatMessageBody(usePluginClientConfig(), event, viewerId);
