import type { MarkdownIt, StateBlock, StateInline } from 'markdown-it';
import { getInlineLatexAt } from '../math';
import { createInsideUrlTest } from '../../lib/regex';
import {
  allowedLinkSchemes,
  isFootnoteHref,
  sanitizeComposedHtml,
  sanitizeText,
} from '../sanitize';
import {
  ALLOWED_TAGS,
  HTML_CONSTRUCT,
  createMarkdownRenderer,
  wrapBlockRule,
} from './markdownCore';

const composerMath = (state: StateInline, silent: boolean): boolean => {
  const match = getInlineLatexAt(state.src, state.pos);
  if (!match || match.end > state.posMax) return false;
  if (!silent) state.push('math_inline', 'math', 0).content = match.latex;
  state.pos = match.end;
  return true;
};

const renderMath = (tag: 'span' | 'div', latex: string): string => {
  const escaped = sanitizeText(latex);
  return `<${tag} data-mx-maths="${escaped}">${escaped}</${tag}>`;
};

// markdown-it 15's text scanner has a fixed terminator list. Keep its terminators plus `|`.
const SPOILER_TEXT = /[^\n!#$%&*+\-:<=>@[\\\]^_`{}|~]+/y;
const addSpoilers = (md: MarkdownIt) => {
  md.inline.ruler.at('text', (state, silent) => {
    SPOILER_TEXT.lastIndex = state.pos;
    const end = Math.min(
      state.posMax,
      SPOILER_TEXT.exec(state.src) ? SPOILER_TEXT.lastIndex : state.pos
    );
    if (end === state.pos) return false;
    if (!silent) state.pending += state.src.slice(state.pos, end);
    state.pos = end;
    return true;
  });
  // Use the normal delimiter stack, so links, code, escapes and nested formatting keep their rules.
  const marker = '|'.charCodeAt(0);
  md.inline.ruler.after('emphasis', 'spoiler', (state, silent) => {
    const { src, pos, posMax } = state;
    if (silent || pos + 2 > posMax || !src.startsWith('||', pos)) return false;
    let end = pos + 2;
    while (end < posMax && src[end] === '|') end += 1;
    const token = state.push('text', '', 0);
    token.content = src.slice(pos, end);
    if (end === pos + 2) {
      // Like composer decorations, only whitespace (not punctuation) limits flanking.
      state.delimiters.push({
        marker,
        length: 0,
        token: state.tokens.length - 1,
        end: -1,
        open: end < posMax && /\S/.test(src.charAt(end)),
        close: /\S/.test(src.charAt(pos - 1)),
      });
    }
    state.pos = end;
    return true;
  });
  md.inline.ruler2.before('emphasis', 'spoiler', (state) => {
    for (const delimiters of [
      state.delimiters,
      ...state.tokens_meta.flatMap((meta) => (meta?.delimiters ? [meta.delimiters] : [])),
    ]) {
      for (const { marker: char, token, end } of delimiters) {
        if (char !== marker || end < 0) continue;
        Object.assign(state.tokens[token]!, { type: 'spoiler_open', content: '' });
        Object.assign(state.tokens[delimiters[end]!.token]!, {
          type: 'spoiler_close',
          content: '',
        });
      }
    }
  });
  md.renderer.rules.spoiler_open = () => '<span data-mx-spoiler>';
  md.renderer.rules.spoiler_close = () => '</span>';
};

// The GFM table rule consumes pipes before inline parsing. Hide the pipes of an unambiguous
// spoiler during table splitting, with no offset changes. Compact empty cells (`|a||b|`) and
// escaped pipes keep their normal GFM meanings. NUL cannot occur after markdown-it normalizes input.
const addTableSpoilers = (md: MarkdownIt) => {
  const masked = new WeakMap<StateBlock, string>();
  wrapBlockRule(md, 'table', (table) => (state, start, end, silent) => {
    const source = state.src;
    let alternate = masked.get(state);
    if (alternate === undefined) {
      alternate = source.replace(
        /(?<=^|[\s([{])\|\|(?![\s|])(?:\\[^\n]|[^\\|\n]|\|(?!\|))*(?<!\s)\|\|(?!\|)/g,
        (spoiler) => spoiler.replace(/(?<!\\)\|/g, '\0')
      );
      masked.set(state, alternate);
    }
    const from = state.tokens.length;
    try {
      state.src = alternate;
      if (!table(state, start, end, silent)) return false;
    } finally {
      state.src = source;
    }
    if (silent) return true;
    for (let i = from; i < state.tokens.length; i += 1) {
      const token = state.tokens[i]!;
      if (token.type === 'inline') token.content = token.content.replaceAll('\0', '|');
    }
    return true;
  });
};

const composerRenderer = (schemes: string[]) => {
  const configure = (md: MarkdownIt) => {
    const allowsLink = (url: string) =>
      isFootnoteHref(url) ||
      (schemes.includes(url.split(':', 1)[0]!.toLowerCase()) && url.includes(':'));
    let parsingImage = false;
    md.validateLink = (url) => parsingImage || allowsLink(url);
    const image = md.inline.ruler.__rules__.find((rule) => rule.name === 'image')!.fn;
    const renderImage = md.renderer.rules.image!;
    // Parse even a blocked image destination so we can keep its alt text. Other links still
    // use the normal validator; anything parsed inside an image label is rendered as text.
    md.inline.ruler.at('image', (state, silent) => {
      if (!state.src.startsWith('![', state.pos)) return false;
      const previous = parsingImage;
      parsingImage = true;
      try {
        const matched = image(state, silent);
        const token = state.tokens.at(-1);
        if (matched && !silent && state.linkLevel > 0 && token?.type === 'image')
          token.meta = { inLink: true };
        return matched;
      } finally {
        parsingImage = previous;
      }
    });
    md.renderer.rules.image = (tokens, index, opts, env, renderer) => {
      const imageToken = tokens[index]!;
      const src = imageToken.attrGet('src');
      const url = typeof src === 'string' ? src : '';
      if (/^mxc:\/\//i.test(url)) return renderImage(tokens, index, opts, env, renderer);
      const label = sanitizeText(
        renderer.renderInlineAsText(imageToken.children ?? [], opts, env) || url || '![]()'
      );
      return allowsLink(url) && !(imageToken.meta as { inLink?: boolean } | null)?.inLink
        ? `<a href="${sanitizeText(url)}">${label}</a>`
        : label;
    };
    // Entity-like query text is part of a literal URL, not a character reference.
    const entity = md.inline.ruler.__rules__.find((rule) => rule.name === 'entity')!.fn;
    const urlTests = new WeakMap<StateInline, (index: number) => boolean>();
    md.inline.ruler.at('entity', (state, silent) => {
      if (state.src[state.pos] !== '&') return false;
      let insideUrl = urlTests.get(state);
      if (!insideUrl) {
        insideUrl = createInsideUrlTest(state.src);
        urlTests.set(state, insideUrl);
      }
      return !insideUrl(state.pos) && entity(state, silent);
    });
    md.inline.ruler.at('math_inline', composerMath);
    md.renderer.rules.math_inline = (tokens, index) => renderMath('span', tokens[index]!.content);
    md.renderer.rules.math_block = (tokens, index) =>
      `${renderMath('div', tokens[index]!.content.trim())}\n`;
    // Matrix permits alignment attributes, not arbitrary cell styles.
    for (const type of ['th_open', 'td_open']) {
      md.renderer.rules[type] = (tokens, index, options, _env, renderer) => {
        const token = tokens[index]!;
        const alignment = token.attrGet('style');
        if (typeof alignment === 'string')
          token.attrs = [['align', alignment.slice('text-align:'.length)]];
        return renderer.renderToken(tokens, index, options);
      };
    }
    addSpoilers(md);
    addTableSpoilers(md);
  };
  return createMarkdownRenderer({ composer: true, configure });
};

const renderers = new Map<string, ReturnType<typeof composerRenderer>>();
const MAX_RENDERERS = 16;
const rendererFor = (linkSchemes?: readonly string[]) => {
  const schemes = allowedLinkSchemes(linkSchemes).sort();
  const key = schemes.join(',');
  const cached = renderers.get(key);
  if (cached) return cached;
  const renderer = composerRenderer(schemes);
  if (renderers.size >= MAX_RENDERERS) renderers.delete(renderers.keys().next().value!);
  renderers.set(key, renderer);
  return renderer;
};

export type MarkdownAtoms = {
  prefix: string;
  values: { plain: string; html: string; link: boolean }[];
};

export const renderComposerMarkdown = (
  source: string,
  linkSchemes?: readonly string[],
  inline = false,
  atoms?: MarkdownAtoms
): string => {
  const renderer = rendererFor(linkSchemes);
  const pattern = atoms && atoms.values.length > 0 ? `${atoms.prefix}(\\d+)Z` : undefined;
  const plainAtoms = pattern ? new RegExp(pattern, 'g') : undefined;
  const expandPlain = (text: string) =>
    plainAtoms
      ? text.replace(plainAtoms, (match, id: string) => atoms?.values[Number(id)]?.plain ?? match)
      : text;
  const rendered = inline ? renderer.renderInline(source) : renderer.render(source);
  // Do this before sanitizing, including raw HTML block tokens (which can contain inline HTML).
  // An atom in an attribute is never markup, and the URL rules see its final value.
  const allowed = rendered.replace(HTML_CONSTRUCT, (construct, name?: string) =>
    name && ALLOWED_TAGS.has(name.toLowerCase())
      ? expandPlain(construct)
      : expandPlain(sanitizeText(construct))
  );
  const sanitized = sanitizeComposedHtml(allowed, linkSchemes);
  if (!pattern || !atoms) return sanitized;
  let literal = 0;
  const math: boolean[] = [];
  let links = 0;
  // Sanitized attributes contain no literal angle brackets. Expand only in text, and never as
  // markup in code, in a math expression, or when a pill would nest an anchor inside an anchor.
  return sanitized.replace(new RegExp(`<[^>]*>|${pattern}`, 'g'), (match, id?: string) => {
    if (id !== undefined) {
      const atom = atoms.values[Number(id)];
      return atom ? (literal > 0 || (links > 0 && atom.link) ? atom.plain : atom.html) : match;
    }
    if (/^<(?:span|div)[\s>]/.test(match)) {
      const isMath = /\sdata-mx-maths=/.test(match);
      math.push(isMath);
      if (isMath) literal += 1;
    }
    if (/^<\/(?:span|div)>/.test(match) && math.pop()) literal -= 1;
    if (/^<(?:code|pre)[\s>]/.test(match)) literal += 1;
    if (/^<\/(?:code|pre)>/.test(match)) literal -= 1;
    if (/^<a[\s>]/.test(match)) links += 1;
    if (match === '</a>') links -= 1;
    return match;
  });
};
