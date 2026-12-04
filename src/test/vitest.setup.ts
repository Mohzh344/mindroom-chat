import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { vi } from 'vitest';
import en from '../app/i18n/englishResources';

// React 19's React.act (now re-exported by react-test-renderer too) checks this flag on every call.
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// React 19 logs a deprecation warning on every react-test-renderer create() call. Silence only
// that exact message while letting every other console.error reach test spies unchanged.
const REACT_TEST_RENDERER_DEPRECATION =
  'react-test-renderer is deprecated. See https://react.dev/warnings/react-test-renderer';

vi.mock('react-test-renderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-test-renderer')>();
  const create: typeof actual.create = (...args) => {
    const currentError = console.error;
    console.error = (...errorArgs: unknown[]) => {
      if (errorArgs[0] === REACT_TEST_RENDERER_DEPRECATION) return;
      currentError.apply(console, errorArgs);
    };
    try {
      return actual.create(...args);
    } finally {
      console.error = currentError;
    }
  };
  return { ...actual, default: { ...actual, create }, create };
});

// Component tests do not transform vanilla-extract files. Browser coverage
// exercises the real material recipe; unit tests only need its composed class.
vi.mock('../app/ui/styles/Glass.css', () => ({
  glassShadow: '--glass-shadow',
  surfaceContainer: '--surface-container',
  glassFloating: 'glass-floating',
  glassInheritTint: 'glass-inherit-tint',
  glassScrollPanel: 'glass-scroll-panel',
  glassFlat: 'glass-flat',
  glassFadeDown: 'glass-fade-down',
  glassOutline: 'glass-outline',
  glassDenseOverBackdrop: 'glass-dense-over-backdrop',
  glassOverFadingBackdrop: 'glass-over-fading-backdrop',
  glassExpanded: 'glass-expanded',
  glassSurface: () => 'glass-surface',
}));
vi.mock('../app/ui/styles/Segmented.css', () => ({ Segments: 'segments', Segment: 'segment' }));
vi.mock('../app/ui/ThreadActivity.css', () => ({
  Activity: 'activity',
  Line: 'activity-line',
  Icon: {
    neutral: 'activity-icon',
    success: 'activity-icon-success',
    critical: 'activity-icon-critical',
    warning: 'activity-icon-warning',
  },
  Title: 'activity-title',
  Detail: 'activity-detail',
  Chevron: 'activity-chevron',
  Panel: 'activity-panel',
  MonoOutput: 'activity-mono-output',
  MUTED_LIVE_OPACITY: 0.95,
  Output: 'activity-output',
  OutputLabel: 'activity-output-label',
  Row: 'activity-row',
  RowBody: 'activity-row-body',
  RowName: 'activity-row-name',
  RowHead: 'activity-row-head',
  Elapsed: 'activity-elapsed',
  RowText: 'activity-row-text',
  Result: 'activity-result',
}));
vi.mock('../app/avatars/UserAvatar.css', () => ({ UserAvatar: 'user-avatar' }));
// The canvas hosts' tests replace folds with stand-ins that have no theme colors.
vi.mock('../app/messages/canvas/canvasHost.css', () => ({
  Error: 'Error',
  Notice: 'Notice',
  Staged: 'Staged',
  AnswerCard: 'AnswerCard',
  CountdownTrack: 'CountdownTrack',
  StagedRow: 'StagedRow',
  StagedInfo: 'StagedInfo',
  IconLine: 'IconLine',
  SrOnly: 'SrOnly',
  StatusDot: 'StatusDot',
  Chips: 'Chips',
  Chip: 'Chip',
  StagedActions: 'StagedActions',
  Data: 'Data',
  StickyAnswer: 'StickyAnswer',
  SentIcon: 'SentIcon',
  InlineCard: 'InlineCard',
  InlineCardHeader: 'InlineCardHeader',
  InlineCardTitle: 'InlineCardTitle',
  InlineCardControls: 'InlineCardControls',
  InlineCardInfo: 'InlineCardInfo',
  InlineCardAction: 'InlineCardAction',
  InlineCardNote: 'InlineCardNote',
  InlineCardBody: 'InlineCardBody',
}));
vi.mock('../app/messages/reply/ReplyDetails.css', () => {
  const parts = {
    cacheRead: 'part-cache-read',
    cacheWrite: 'part-cache-write',
    notCached: 'part-not-cached',
    newInput: 'part-new-input',
    input: 'part-input',
    output: 'part-output',
  };
  return {
    Body: 'reply-details',
    Lead: 'reply-details-lead',
    Tile: 'reply-details-tile',
    ModelName: 'reply-details-model-name',
    ModelSource: 'reply-details-model-source',
    Status: { error: 'reply-details-status-error', cancelled: 'reply-details-status-cancelled' },
    CostCard: 'reply-details-cost-card',
    CostFigures: { one: 'reply-details-cost-figures-one', two: 'reply-details-cost-figures-two' },
    CostFigure: 'reply-details-cost-figure',
    CostLabel: 'reply-details-cost-label',
    CostValue: 'reply-details-cost-value',
    CostNote: 'reply-details-cost-note',
    CostPart: 'reply-details-cost-part',
    CostPartValue: 'reply-details-cost-part-value',
    Bars: 'reply-details-bars',
    HiddenLabel: 'reply-details-hidden-label',
    Bar: { earlier: 'bar-earlier', current: 'bar-current', later: 'bar-later' },
    Caption: 'reply-details-caption',
    Range: 'reply-details-range',
    Section: 'reply-details-section',
    SectionHeader: 'reply-details-section-header',
    HeaderValue: 'reply-details-header-value',
    Meter: 'reply-details-meter',
    Segment: parts,
    Legend: 'reply-details-legend',
    LegendItem: 'reply-details-legend-item',
    Swatch: parts,
    TokenTotal: 'reply-details-token-total',
    Meta: 'reply-details-meta',
    MetaValue: 'reply-details-meta-value',
    TechnicalSummary: 'reply-details-technical-summary',
    TechnicalRows: 'reply-details-technical-rows',
    Identifier: 'reply-details-identifier',
  };
});
vi.mock('../app/ui/glass/Surface.css', () => ({
  inheritSurface: 'surface-inherit',
  iconButtonSurface: 'icon-button-surface',
  menuSurface: 'menu-surface',
  menuItemSurface: 'menu-item-surface',
  menuRadius: '0.875rem',
  menuItemRadius: '0.625rem',
  floatingCardSurface: 'floating-card-surface',
}));
vi.mock('../app/ui/styles/RoomOverlay.css', () => ({
  Header: 'room-header',
  HeaderInThread: 'room-header-in-thread',
  Footer: 'room-footer',
  FooterOnPhone: 'room-footer-on-phone',
  DockRow: 'room-dock-row',
  DockBars: 'room-dock-bars',
  Overview: 'room-overview',
  Scroll: 'room-scroll',
  Scrollbar: 'room-scrollbar',
  headerInset: 'var(--room-header-height, 0px)',
  footerInset: 'var(--room-footer-height, 0px)',
  jumpLane: 'var(--room-jump-lane)',
  topInset: '0px',
  controlsTopInset: '0px',
  overviewInsetStop: {},
}));

// Existing component tests replace Folds primitives with focused doubles.
// Keep those doubles in place without requiring every factory to implement
// the polymorphic helper used only by the visual wrapper.
vi.mock('../app/ui/glass/GlassPrimitives', async () => {
  const folds = await import('folds');
  const wrappers: Record<string, unknown> = {};
  (['Menu', 'MenuItem', 'Modal', 'Dialog', 'Header', 'IconButton', 'Chip'] as const).forEach(
    (name) => {
      Object.defineProperty(wrappers, name, {
        enumerable: true,
        get: () => folds[name],
      });
    }
  );
  Object.defineProperty(wrappers, 'Surface', {
    enumerable: true,
    get: () => folds.Box,
  });
  return wrappers;
});
vi.mock('../app/ui/InsetScrollbar.css', () => ({
  Viewport: 'inset-viewport',
  Track: 'inset-track',
  Thumb: 'inset-thumb',
}));
vi.mock('../app/ui/DialogChrome.css', () => ({
  TouchIcon: 'dialog-touch-icon',
  CloseTouchIcon: 'dialog-close-touch-icon',
  SheetTitleBar: 'dialog-title-bar',
  InsetField: 'dialog-inset-field',
  SheetScrollFrame: 'dialog-scroll-frame',
  SheetScrollViewport: 'dialog-scroll-viewport',
  SheetScrollChain: 'dialog-scroll-chain',
  SheetScrollbar: 'dialog-scrollbar',
  SheetSectionLabel: 'dialog-section-label',
  SheetRow: 'dialog-sheet-row',
  SheetRowAction: 'dialog-row-action',
  SheetRowActionIdle: 'dialog-row-action-idle',
  SheetFooter: 'dialog-sheet-footer',
}));

// Component tests use the real English catalog without browser detection or HTTP.
void i18next.use(initReactI18next).init({
  lng: 'en',
  fallbackLng: 'en',
  initAsync: false,
  resources: { en: { translation: en } },
  interpolation: { escapeValue: false },
  react: { useSuspense: false },
});

class StorageMock implements Storage {
  private values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.values.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

const createStorageMock = (): Storage => new StorageMock();

if (typeof window !== 'undefined' && typeof window.localStorage?.clear !== 'function') {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: createStorageMock(),
  });
}

// jsdom 31 exposes WebkitAnimation in CSSStyleDeclaration without window.AnimationEvent,
// making React listen for webkitAnimationEnd instead of standard animationend.
if (typeof window !== 'undefined' && typeof window.AnimationEvent !== 'function') {
  Object.defineProperty(window, 'AnimationEvent', {
    configurable: true,
    writable: true,
    value: window.Event,
  });
}
