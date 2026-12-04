import { renderLive } from '../../rich-text/markdown/markdownCore';

export const loadLiveMarkdown = async (): Promise<void> => undefined;

/** The HTML for live Markdown. */
export const renderLiveMarkdown = (
  md: string,
  options?: { commonMarkHtml?: boolean }
): string | undefined => renderLive(md, options?.commonMarkHtml);

/** The eager renderer is always ready. */
export const useLiveMarkdownReady = (_wanted = true): boolean => true;
