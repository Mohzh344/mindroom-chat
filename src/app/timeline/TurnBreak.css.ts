import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

// A break in the page: a dashed line across the thread with a pill in its middle, as the date
// and unread dividers are a hairline with a label (roomTimelineRows.tsx DividerLabel).

export const TurnBreak = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto minmax(0, 1fr)',
  alignItems: 'center',
  columnGap: config.space.S200,
  padding: `${config.space.S200} ${config.space.S400}`,
});

export const MembershipBreak = style([
  TurnBreak,
  {
    gridTemplateColumns: 'minmax(12px, 1fr) minmax(0, auto) minmax(12px, 1fr)',
  },
]);

export const Line = style({
  borderBlockStart: `1px dashed ${color.SurfaceVariant.ContainerLine}`,
});

export const Pill = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S200,
  minHeight: toRem(26),
  maxWidth: '100%',
  padding: `0 ${config.space.S300}`,
  borderRadius: config.radii.Pill,
  border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
  background: color.Surface.Container,
  color: color.Surface.OnContainer,
  fontSize: toRem(12),
  fontWeight: config.fontWeight.W500,
  lineHeight: 1.4,
  whiteSpace: 'nowrap',
  cursor: 'pointer',
  selectors: {
    '&:hover': {
      background: color.SurfaceVariant.Container,
      borderColor: color.SurfaceVariant.ContainerActive,
    },
    '&:focus-visible': {
      outline: `2px solid ${color.Primary.Main}`,
      outlineOffset: '2px',
    },
  },
});

export const MembershipPill = style([
  Pill,
  {
    justifyContent: 'center',
    minWidth: 0,
    padding: `${toRem(3)} ${config.space.S300}`,
    lineHeight: 1.35,
    textAlign: 'center',
    whiteSpace: 'normal',
  },
]);

export const PillLabel = style({
  minWidth: 0,
});

export const PillLabelText = style({ display: 'inline-flex', minWidth: 0 });

export const Chevron = style({
  flexShrink: 0,
});

/** The dots on each side of a folded turn's count, which a screen reader skips. */
export const Dots = style({
  letterSpacing: toRem(1),
});

export const SilentBreak = style([MembershipBreak, { paddingBlock: 0 }]);
export const SilentPill = style([Pill, { minWidth: 0 }]);
export const SilentLabel = style([PillLabel, { overflow: 'hidden', textOverflow: 'ellipsis' }]);
export const AuditMuted = style({ color: color.SurfaceVariant.OnContainer });
export const AuditError = style([AuditMuted, { flexShrink: 0, whiteSpace: 'pre' }]);
const auditBorder = `1px solid ${color.SurfaceVariant.ContainerLine}`;
const auditPadding = `${config.space.S200} ${config.space.S300}`;
export const AuditPanel = style({
  margin: `${config.space.S100} ${config.space.S500}`,
  border: auditBorder,
  borderRadius: config.radii.R300,
  background: color.Surface.Container,
  color: color.Surface.OnContainer,
  fontSize: toRem(12),
  overflowWrap: 'anywhere',
  overflow: 'hidden',
});
export const AuditCard = style({
  display: 'grid',
  gap: config.space.S200,
  padding: config.space.S300,
});
export const AuditInset = style({
  borderBlockStart: auditBorder,
  background: `color-mix(in srgb, ${color.SurfaceVariant.Container} 55%, ${color.Surface.Container})`,
});
export const AuditLine = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  columnGap: config.space.S200,
  rowGap: config.space.S100,
  minWidth: 0,
});
export const AuditMeta = style([AuditLine, AuditMuted, { columnGap: config.space.S100 }]);
export const AuditId = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
  minWidth: 0,
});
export const AuditOutcome = style([
  AuditMuted,
  {
    padding: `${toRem(2)} ${toRem(8)}`,
    borderRadius: config.radii.Pill,
    background: color.SurfaceVariant.Container,
    fontWeight: config.fontWeight.W500,
  },
]);
export const AuditPrompt = style([
  AuditMuted,
  {
    whiteSpace: 'pre-wrap',
    padding: auditPadding,
    borderRadius: config.radii.R300,
    background: color.SurfaceVariant.Container,
  },
]);
export const AuditTools = style({ display: 'grid', gap: config.space.S100 });
export const AuditGroupHeader = style([AuditMuted, { padding: auditPadding }]);
export const AuditItem = style({
  selectors: { '&:not(:first-child)': { borderBlockStart: auditBorder } },
});
export const AuditRowButton = style([
  AuditLine,
  {
    width: '100%',
    padding: auditPadding,
    border: 0,
    background: 'transparent',
    color: color.Surface.OnContainer,
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    selectors: {
      '&:hover': { background: color.SurfaceVariant.Container },
      '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: '-2px' },
    },
  },
]);
export const AuditRowStats = style([
  AuditMeta,
  { marginInlineStart: 'auto', columnGap: config.space.S200 },
]);
export const AuditRowError = style([
  AuditOutcome,
  { background: color.Warning.Container, color: color.Warning.OnContainer },
]);
export const AuditFooter = style([
  AuditRowButton,
  { justifyContent: 'center', borderBlockStart: auditBorder },
]);
