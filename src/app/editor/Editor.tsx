import React, {
  ClipboardEventHandler,
  CSSProperties,
  DragEventHandler,
  KeyboardEventHandler,
  ReactNode,
  type Ref,
  useCallback,
  useMemo,
  useState,
} from 'react';
import classNames from 'classnames';
import { Box, Scroll, Text } from 'folds';
import { createEditor, Descendant, Editor } from 'slate';
import { withHistory } from 'slate-history';
import {
  Editable,
  RenderElementProps,
  RenderLeafProps,
  RenderPlaceholderProps,
  Slate,
  useFocused,
  useSelected,
  withReact,
} from 'slate-react';
import { BlockType } from './types';
import type {
  BlockElement,
  CustomElement,
  FormattedText,
  HeadingElement,
  InlineElement,
} from './slate';
import { withWordUndo } from './history';
import {
  createParagraphElement,
  isAfterMentionSpace,
  withInlineElements,
  withRichFragmentPaste,
} from './utils';
import { createMarkdownDecorate, type MarkdownLeaf } from './markdownDecorations';
import * as css from './Editor.css';
import { useOptionalMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../matrix/hooks/useMediaAuthentication';
import { useAvatarImage } from '../avatars/useAvatarImage';
import { mxcUrlToHttp } from '../matrix/mediaUrl';
import { findShortcut, usesCommandKey } from '../shortcuts/shortcuts';
import { openOverlay } from '../shortcuts/shortcutDom';
import { hasShortcutHandler } from '../shortcuts/useShortcut';
import { revealDirectionControls } from '../ui/directional';

/** Creates the composer's Slate editor: React, history, word-wise undo, rich paste, inline atoms. */
export const createComposerEditor = (): Editor =>
  withInlineElements(withRichFragmentPaste(withWordUndo(withHistory(withReact(createEditor())))));

/** Creates the composer's Slate editor once per mount. */
export const useEditor = (): Editor => {
  const [editor] = useState(createComposerEditor);
  return editor;
};

/**
 * A custom emoji in the text box: its image at text height, or its `:shortcode:` as a chip where
 * no client can resolve the image.
 */
function EditorCustomEmoji({
  mxc,
  shortcode,
  active,
}: {
  mxc: string;
  shortcode: string;
  active: boolean;
}) {
  const client = useOptionalMatrixClient();
  const authenticated = useMediaAuthentication();
  const src = client
    ? (mxcUrlToHttp(client, mxc, authenticated, 64, 64, 'scale') ?? undefined)
    : undefined;
  const { imageSrc, onImageError } = useAvatarImage(src, client);
  if (!imageSrc) {
    return (
      <span className={classNames(css.InlineChip, active && css.InlineChipSelected)}>
        :{shortcode}:
      </span>
    );
  }
  return (
    <img
      className={classNames(css.Emoticon, active && css.InlineChipSelected)}
      src={imageSrc}
      alt={`:${shortcode}:`}
      title={`:${shortcode}:`}
      draggable={false}
      onError={onImageError}
    />
  );
}

function InlineAtom({
  attributes,
  children,
  element,
}: RenderElementProps & { element: InlineElement }) {
  const selected = useSelected();
  const focused = useFocused();
  const active = selected && focused;

  if (element.type === BlockType.Emoticon) {
    return (
      <span {...attributes} contentEditable={false}>
        {element.key.startsWith('mxc://') ? (
          <EditorCustomEmoji mxc={element.key} shortcode={element.shortcode} active={active} />
        ) : (
          element.key
        )}
        {children}
      </span>
    );
  }

  let label: string;
  let highlight = false;
  if (element.type === BlockType.Mention) {
    // The label is text the message sends, such as one an edited message already holds.
    label = revealDirectionControls(element.name);
    highlight = element.highlight;
  } else if (element.type === BlockType.PasteMarker) {
    label = element.fileName;
  } else {
    return <span {...attributes}>{children}</span>;
  }

  return (
    <span
      {...attributes}
      contentEditable={false}
      data-editor-inline={element.type}
      className={classNames(
        css.InlineChip,
        highlight && css.InlineChipHighlight,
        active && css.InlineChipSelected
      )}
    >
      {label}
      {children}
    </span>
  );
}

type BlockTag = {
  Tag: 'blockquote' | 'div' | 'li' | 'ol' | 'p' | 'pre' | 'ul';
  className?: string;
  style?: CSSProperties;
};

/** Block elements that are one HTML tag around their children. */
type TaggedBlock = Exclude<BlockElement, HeadingElement>;

const blockTags: Record<TaggedBlock['type'], BlockTag> = {
  [BlockType.Paragraph]: { Tag: 'p', style: { margin: 0 } },
  [BlockType.QuoteLine]: { Tag: 'p', style: { margin: 0 } },
  [BlockType.CodeBlock]: { Tag: 'pre', className: css.CodeBlock },
  [BlockType.CodeLine]: { Tag: 'div' },
  [BlockType.BlockQuote]: { Tag: 'blockquote', className: css.BlockQuote },
  [BlockType.ListItem]: { Tag: 'li' },
  [BlockType.OrderedList]: { Tag: 'ol' },
  [BlockType.UnorderedList]: { Tag: 'ul' },
};

const isTaggedBlock = (element: CustomElement): element is TaggedBlock => element.type in blockTags;

function RenderElement(props: RenderElementProps) {
  const { attributes, children } = props;
  const element = props.element;

  if (isTaggedBlock(element)) {
    const { Tag, className, style } = blockTags[element.type];
    return (
      <Tag {...attributes} className={className} style={style}>
        {children}
      </Tag>
    );
  }

  switch (element.type) {
    case BlockType.Heading:
      return (
        <Text as={`h${element.level}`} size={`H${element.level + 2}` as 'H3'} {...attributes}>
          {children}
        </Text>
      );
    case BlockType.Link:
      return (
        <a {...attributes} href={element.href}>
          {children}
        </a>
      );
    default:
      return <InlineAtom {...props} element={element} />;
  }
}

function RenderLeaf({ attributes, children, leaf: node }: RenderLeafProps) {
  const leaf: FormattedText & MarkdownLeaf = node;
  let content = children;
  if (leaf.code) content = <code className={css.InlineCode}>{content}</code>;
  if (leaf.bold) content = <strong>{content}</strong>;
  if (leaf.italic) content = <i>{content}</i>;
  if (leaf.underline) content = <u>{content}</u>;
  if (leaf.strikeThrough) content = <s>{content}</s>;
  if (leaf.spoiler) content = <span className={css.Spoiler}>{content}</span>;
  if (leaf.linkLabel) content = <span className={css.MarkdownLink}>{content}</span>;
  if (leaf.marker) content = <span className={css.MarkdownMarker}>{content}</span>;
  return <span {...attributes}>{content}</span>;
}

function RenderPlaceholder({ attributes, children }: RenderPlaceholderProps) {
  return (
    <span {...attributes} className={css.EditorPlaceholder} style={{}}>
      <Text as="span" truncate>
        {children}
      </Text>
    </span>
  );
}

export type EditorLayout = 'row' | 'stacked';

/** What the editor frames: `top` and `bottom` rows around the text row, `before` and `after` controls beside the text box. */
type EditorSlots = Partial<Record<'top' | 'bottom' | 'before' | 'after', ReactNode>>;

type CustomEditorProps = EditorSlots & {
  editor: Editor;
  /** The document at mount, such as the message being edited; one empty line when not given. */
  initialValue?: Descendant[];
  /** Names the text box for code: `data-editable-name`, such as `RoomInput` for the composer. */
  editableName?: string;
  /** Accessible name of the text box; the placeholder when not given. */
  ariaLabel?: string;
  placeholder?: string;
  /** Tallest the text box grows before it scrolls; `50vh` by default. */
  maxHeight?: string;
  /**
   * The composer's frame, which can change without remounting the text box: `row` puts the
   * controls beside the text, `stacked` under it (text at least two lines tall). Without it,
   * the controls sit beside the text in a plain row.
   */
  layout?: EditorLayout;
  /** A `stacked` frame wide enough holds the `bottom` row between its leading and trailing controls. */
  inlineBottom?: boolean;
  className?: string;
  style?: CSSProperties;
  readOnly?: boolean;
  /**
   * Shows typed Markdown styled, its syntax dimmed but kept as text, as the message will send it:
   * on where the message reads Markdown (the `isMarkdown` setting).
   */
  styleMarkdown?: boolean;
  /** The extra URI schemes Markdown links may use, as sending takes them. */
  linkSchemes?: readonly string[];
  /** Whether `/plain` at the start sends without Markdown, as the room composer does. */
  markdownCommands?: boolean;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  onKeyUp?: KeyboardEventHandler<HTMLDivElement>;
  onChange?: (value: Descendant[]) => void;
  onPaste?: ClipboardEventHandler<HTMLDivElement>;
  /** Takes a drop before Slate does; one it prevents inserts nothing. */
  onDrop?: DragEventHandler<HTMLDivElement>;
  ref?: Ref<HTMLDivElement>;
};

// Module-level renderers keep one identity for every editor, so Slate never re-renders for them.
const renderElement = (props: RenderElementProps) => <RenderElement {...props} />;
const renderLeaf = (props: RenderLeafProps) => <RenderLeaf {...props} />;
const renderPlaceholder = (props: RenderPlaceholderProps) => <RenderPlaceholder {...props} />;

/**
 * The app shortcut that takes the key from the text box, such as Option (Alt) with
 * an arrow in an empty composer, which opens the room above or below. On Apple platforms Slate
 * moves by line on those keys, also in an empty text box, and its preventDefault would keep them
 * from the shortcut listener on the window.
 */
const editorShortcut = (event: KeyboardEvent) =>
  findShortcut(event, {
    apple: usesCommandKey(),
    composing: false,
    computer: false,
    overlay: openOverlay(),
    registered: hasShortcutHandler,
  });

/** A row of controls beside the text box; renders nothing without controls. */
function EditorControls({ children, className }: { children?: ReactNode; className?: string }) {
  if (!children) return null;
  return (
    <Box
      shrink="No"
      gap="100"
      alignItems="Center"
      className={classNames(css.EditorOptions, className)}
    >
      {children}
    </Box>
  );
}

/** The composer text box: Slate editing between optional leading and trailing controls. */
export function CustomEditor({ ref, ...props }: CustomEditorProps) {
  // Slate indexes nodes by identity in module-level WeakMaps; shared nodes retain old editors and their React trees.
  const [emptyDocument] = useState<Descendant[]>(() => [createParagraphElement()]);
  const { editor, onChange, top, bottom, before, after, className, style } = props;
  const { placeholder, ariaLabel = placeholder, editableName, maxHeight = '50vh', layout } = props;
  const { readOnly, onKeyDown, onKeyUp, onPaste, onDrop, initialValue = emptyDocument } = props;
  const { styleMarkdown, linkSchemes, markdownCommands, inlineBottom } = props;
  const decorate = useMemo(
    () =>
      styleMarkdown
        ? createMarkdownDecorate({ linkSchemes, commands: markdownCommands })
        : undefined,
    [styleMarkdown, linkSchemes, markdownCommands]
  );

  // Returning true without preventing default skips Slate and lets the key reach the
  // window shortcut listener unprevented.
  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      onKeyDown?.(event);
      if (event.isDefaultPrevented() || event.isPropagationStopped()) return true;
      const shortcut = editorShortcut(event.nativeEvent);
      // An empty editor can still undo a deletion. Use Slate's history before the app's,
      // including on layouts where the app recognized the chord but Slate's key code may not.
      if (shortcut === 'undoResolve' && !readOnly && editor.history.undos.length > 0) {
        event.preventDefault();
        editor.undo();
        return true;
      }
      return shortcut !== undefined;
    },
    [editor, onKeyDown, readOnly]
  );

  // The space a picked mention brings stands in for the one typed after the name. Android's
  // input events cannot be cancelled; that space stays there.
  const handleBeforeInput = useCallback(
    (event: InputEvent) => {
      if (event.inputType !== 'insertText' || event.data !== ' ' || !event.cancelable) return;
      if (isAfterMentionSpace(editor)) event.preventDefault();
    },
    [editor]
  );

  const textBox = (
    <Editable
      className={css.EditorTextarea}
      data-editable-name={editableName}
      // The text runs in the direction of the language it starts in, whatever the app language.
      dir="auto"
      // Chat is full of names, numbers and file names a dictionary does not know, so the browser
      // draws no spell-check squiggles here, as in MindRoom Chat.
      spellCheck={false}
      aria-label={ariaLabel}
      readOnly={readOnly}
      placeholder={placeholder}
      renderPlaceholder={renderPlaceholder}
      renderElement={renderElement}
      renderLeaf={renderLeaf}
      decorate={decorate}
      onPaste={onPaste}
      onDrop={onDrop}
      onKeyUp={onKeyUp}
      onKeyDown={handleKeyDown}
      onDOMBeforeInput={handleBeforeInput}
      style={layout ? css.textMinHeightStyle : undefined}
    />
  );
  // The thumb shows whenever the text overflows, not only under a pointer: on a touch screen, or
  // with the pointer elsewhere, it is the only sign of the lines out of view.
  const scroll = (scrollClassName?: string) => (
    <Scroll
      hideTrack
      visibility="Always"
      size="300"
      variant="SurfaceVariant"
      style={{ maxHeight }}
      className={classNames(css.EditorTextareaScroll, scrollClassName)}
      data-composer-editor-scrollport
    >
      {textBox}
    </Scroll>
  );

  return (
    <div
      ref={ref}
      style={style}
      className={classNames(css.Editor, layout && inlineBottom && css.EditorFrame, className)}
    >
      <Slate initialValue={initialValue} editor={editor} onChange={onChange}>
        {top}
        {layout ? (
          <div
            className={classNames(css.EditorGrid, layout === 'stacked' && css.EditorGridStacked)}
            data-editor-layout={layout}
          >
            {/* The text box first, so no layout moves it; the bottom row after the leading
                controls, so Tab reaches a toolbar right after the button that showed it. */}
            {scroll(css.EditorSlotText)}
            <EditorControls className={css.EditorSlotBefore}>{before}</EditorControls>
            {bottom && <div className={css.EditorSlotBottom}>{bottom}</div>}
            <EditorControls className={css.EditorSlotAfter}>{after}</EditorControls>
          </div>
        ) : (
          <>
            <Box alignItems="Start">
              <EditorControls>{before}</EditorControls>
              {scroll()}
              <EditorControls>{after}</EditorControls>
            </Box>
            {bottom}
          </>
        )}
      </Slate>
    </div>
  );
}
