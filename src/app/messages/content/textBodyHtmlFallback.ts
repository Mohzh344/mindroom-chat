import { formatMarkdownTextBodyAsHtml, formatMessageTextBodyAsHtml } from '../html/blocks';

export const withTextBodyHtmlFallback = (
  bodyContent: Record<string, unknown>,
  fromMindroomAgent: boolean
) => {
  if (typeof bodyContent.formatted_body === 'string' || typeof bodyContent.body !== 'string') {
    return bodyContent;
  }
  const formattedBody =
    (fromMindroomAgent && formatMarkdownTextBodyAsHtml(bodyContent.body)) ||
    formatMessageTextBodyAsHtml(bodyContent.body);
  return formattedBody
    ? { ...bodyContent, format: 'org.matrix.custom.html', formatted_body: formattedBody }
    : bodyContent;
};
