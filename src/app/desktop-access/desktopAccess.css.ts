import { globalStyle, style, styleVariants } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const ModalDialog = style({
  selectors: {
    '&&': {
      maxHeight: `min(85dvh, calc(100% - 2 * ${config.space.S400}))`,
    },
  },
});

export const ModalDialogLimits = style({
  selectors: {
    '&&': {
      maxWidth: `min(${toRem(600)}, calc(100% - 2 * ${config.space.S400}))`,
    },
  },
});

export const ModalHeader = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S300,
  width: '100%',
  paddingBlock: config.space.S300,
  paddingInline: config.space.S400,
  borderBlockEnd: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  flexShrink: 0,
});

export const ModalBody = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S400,
  width: '100%',
  padding: config.space.S400,
  overflowY: 'auto',
  flex: '1 1 auto',
  minHeight: 0,
});

globalStyle(`${ModalBody} > *`, {
  flexShrink: 0,
});

export const ModalStatusBar = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  width: '100%',
  paddingBlock: config.space.S200,
  paddingInline: config.space.S400,
  borderBlockStart: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  flexShrink: 0,
});

export const ModalFooter = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  flexWrap: 'wrap',
  gap: config.space.S200,
  width: '100%',
  paddingBlock: config.space.S300,
  paddingInline: config.space.S400,
  borderBlockStart: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  flexShrink: 0,
});

export const StatusPill = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
  paddingBlock: toRem(3),
  paddingInline: config.space.S200,
  borderRadius: config.radii.Pill,
  fontWeight: 600,
  whiteSpace: 'nowrap',
  flexShrink: 0,
});

export const StatusPillTone = styleVariants({
  active: {
    backgroundColor: color.Success.Container,
    color: color.Success.OnContainer,
    border: `${config.borderWidth.B300} solid ${color.Success.ContainerLine}`,
  },
  waiting: {
    backgroundColor: color.Warning.Container,
    color: color.Warning.OnContainer,
    border: `${config.borderWidth.B300} solid ${color.Warning.ContainerLine}`,
  },
  neutral: {
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  },
  critical: {
    backgroundColor: color.Critical.Container,
    color: color.Critical.OnContainer,
    border: `${config.borderWidth.B300} solid ${color.Critical.ContainerLine}`,
  },
});

export const StatusDot = style({
  width: toRem(8),
  height: toRem(8),
  borderRadius: config.radii.Pill,
  flexShrink: 0,
});

export const StatusDotTone = styleVariants({
  active: { backgroundColor: color.Success.Main },
  waiting: { backgroundColor: color.Warning.Main },
  neutral: { backgroundColor: color.SurfaceVariant.OnContainer },
  critical: { backgroundColor: color.Critical.Main },
});

export const StatusBanner = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  borderRadius: config.radii.R400,
});

globalStyle(`${StatusBanner} svg`, {
  flexShrink: 0,
});

export const StatusBannerTone = styleVariants({
  active: {
    backgroundColor: color.Success.Container,
    color: color.Success.OnContainer,
    border: `${config.borderWidth.B300} solid ${color.Success.ContainerLine}`,
  },
  waiting: {
    backgroundColor: color.Warning.Container,
    color: color.Warning.OnContainer,
    border: `${config.borderWidth.B300} solid ${color.Warning.ContainerLine}`,
  },
  critical: {
    backgroundColor: color.Critical.Container,
    color: color.Critical.OnContainer,
    border: `${config.borderWidth.B300} solid ${color.Critical.ContainerLine}`,
  },
});

export const DisclosureBox = style({
  padding: config.space.S300,
  borderRadius: config.radii.R400,
  backgroundColor: color.SurfaceVariant.Container,
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
});

export const PermissionList = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
});

export const PermissionItem = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S300,
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  borderRadius: config.radii.R400,
  backgroundColor: color.SurfaceVariant.Container,
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  flexWrap: 'wrap',
});

export const SasCodeBox = style({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: config.space.S100,
  paddingBlock: config.space.S400,
  paddingInline: config.space.S300,
  borderRadius: config.radii.R400,
  backgroundColor: color.Background.Container,
  border: `${config.borderWidth.B300} solid ${color.Primary.ContainerLine}`,
});

export const SasCodeDigits = style({
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  fontSize: toRem(28),
  fontWeight: 700,
  letterSpacing: toRem(6),
  fontVariantNumeric: 'tabular-nums',
  userSelect: 'all',
});

export const AgentPickerButton = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S300,
  width: '100%',
  paddingBlock: config.space.S300,
  paddingInline: config.space.S300,
  textAlign: 'start',
  font: 'inherit',
  color: 'inherit',
  cursor: 'pointer',
  borderRadius: config.radii.R400,
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  backgroundColor: color.SurfaceVariant.Container,
  selectors: {
    '&:hover': {
      backgroundColor: color.SurfaceVariant.ContainerHover,
    },
    '&:focus-visible': {
      outline: `2px solid ${color.Primary.Main}`,
      outlineOffset: toRem(2),
    },
  },
});

export const LimitsSection = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S400,
  padding: config.space.S400,
  borderRadius: config.radii.R400,
  backgroundColor: color.SurfaceVariant.Container,
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  flexShrink: 0,
});

export const LimitsSubsection = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
});

export const LimitsSubsectionTitle = style({
  fontWeight: 600,
});

export const LimitsChoiceGrid = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
  gap: config.space.S200,
  '@media': {
    '(max-width: 520px)': {
      gridTemplateColumns: '1fr',
    },
  },
});

export const LimitsToggleGroup = style({
  display: 'flex',
  flexDirection: 'column',
  borderRadius: config.radii.R300,
  backgroundColor: color.Surface.Container,
  border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  overflow: 'hidden',
});

export const LimitsToggleRow = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S200,
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  selectors: {
    '& + &': {
      borderBlockStart: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
    },
  },
});

export const LimitsOptionButton = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S200,
  width: '100%',
  minHeight: toRem(40),
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  textAlign: 'start',
  font: 'inherit',
  color: 'inherit',
  cursor: 'pointer',
  borderRadius: config.radii.R300,
  border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  backgroundColor: color.Surface.Container,
  selectors: {
    '&:hover:not(:disabled)': {
      backgroundColor: color.Surface.ContainerHover,
    },
    '&:focus-visible': {
      outline: `2px solid ${color.Primary.Main}`,
      outlineOffset: toRem(2),
    },
    '&:disabled': {
      opacity: 0.6,
      cursor: 'default',
    },
  },
});

globalStyle(`${LimitsOptionButton} svg`, {
  flexShrink: 0,
});

export const LimitsOptionSelected = style({
  borderColor: color.Primary.Main,
  backgroundColor: color.Primary.Container,
  color: color.Primary.OnContainer,
  selectors: {
    '&:hover:not(:disabled)': {
      backgroundColor: color.Primary.ContainerHover,
    },
  },
});

export const ChecklistBox = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(2),
  maxHeight: toRem(220),
  overflowY: 'auto',
  padding: config.space.S100,
  borderRadius: config.radii.R300,
  backgroundColor: color.Surface.Container,
  border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
});

export const ChecklistRow = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  flexShrink: 0,
  paddingBlock: config.space.S200,
  paddingInline: config.space.S200,
  borderRadius: config.radii.R300,
  cursor: 'pointer',
  selectors: {
    '&:hover:not([data-disabled="true"])': {
      backgroundColor: color.Surface.ContainerHover,
    },
    '&[data-disabled="true"]': {
      cursor: 'default',
    },
    '&:has(input:focus-visible)': {
      outline: `2px solid ${color.Primary.Main}`,
      outlineOffset: toRem(-2),
    },
  },
});

export const ChecklistRowText = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(2),
  flex: '1 1 auto',
  minWidth: 0,
});

globalStyle(`${ChecklistRow}[data-disabled="true"] ${ChecklistRowText}`, {
  opacity: 0.6,
});

globalStyle(`${ChecklistRow} input:focus-visible`, {
  outline: 'none',
});

export const FolderRow = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S200,
  paddingBlock: config.space.S100,
  paddingInline: config.space.S200,
  borderRadius: config.radii.R300,
  backgroundColor: color.Surface.Container,
  border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
});

export const FolderPath = style({
  flex: '1 1 auto',
  minWidth: 0,
});

globalStyle(`${FolderRow} button`, {
  flexShrink: 0,
});

export const CodeCopyBox = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  maxWidth: '100%',
  paddingBlock: config.space.S100,
  paddingInlineStart: config.space.S300,
  paddingInlineEnd: config.space.S100,
  borderRadius: config.radii.R300,
  backgroundColor: color.Background.Container,
  border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
});

export const MonospaceText = style({
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  overflowWrap: 'anywhere',
});

export const ShellApprovalRoot = style({
  display: 'flex',
  flexDirection: 'column',
  height: '100dvh',
  overflow: 'hidden',
  padding: config.space.S300,
  boxSizing: 'border-box',
  backgroundColor: color.Background.Container,
  color: color.Background.OnContainer,
});

export const ShellApprovalCard = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S300,
  flex: '1 1 auto',
  minHeight: 0,
  overflow: 'hidden',
  padding: config.space.S300,
  borderRadius: config.radii.R400,
  backgroundColor: color.Surface.Container,
  border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
});

export const ShellApprovalHeader = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  flexShrink: 0,
});

export const ShellApprovalBody = style({
  flex: '1 1 auto',
  minHeight: 0,
  overflowY: 'auto',
  outlineOffset: toRem(-2),
});

export const ShellApprovalBodyContent = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
});

export const ShellApprovalFooter = style({
  display: 'flex',
  flexDirection: 'column',
  flexShrink: 0,
  borderBlockStart: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  paddingBlockStart: config.space.S200,
});

export const ShellApprovalScrollHint = style({
  paddingBlockEnd: config.space.S200,
});

export const ShellFooterError = style({
  color: color.Critical.Main,
  marginBlockEnd: config.space.S200,
  maxHeight: toRem(72),
  overflowY: 'auto',
  overflowWrap: 'anywhere',
});

const shellToken = style({
  display: 'inline',
  paddingInline: toRem(3),
  borderRadius: config.radii.R300,
  whiteSpace: 'nowrap',
});

export const ShellEscapeToken = style([
  shellToken,
  {
    backgroundColor: color.Warning.Container,
    color: color.Warning.OnContainer,
    border: `1px solid ${color.Warning.ContainerLine}`,
    fontWeight: 600,
  },
]);

export const ShellTabToken = style([
  shellToken,
  {
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
    border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
  },
]);

export const ShellNonAsciiChar = style({
  backgroundColor: color.Warning.Container,
  color: color.Warning.OnContainer,
  borderBlockEnd: `1.5px dotted ${color.Warning.Main}`,
  borderRadius: toRem(2),
});

export const ShellIsolatedText = style({
  unicodeBidi: 'isolate',
  textAlign: 'start',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
});

const shellLineHeight = 1.45;

export const ShellCommandBox = style([
  MonospaceText,
  ShellIsolatedText,
  {
    margin: 0,
    padding: config.space.S200,
    borderRadius: config.radii.R300,
    backgroundColor: color.Background.Container,
    border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
    fontSize: toRem(12),
    lineHeight: shellLineHeight,
    userSelect: 'text',
  },
]);

export const ShellNumberedCommandBox = style([
  ShellCommandBox,
  {
    display: 'grid',
    gridTemplateColumns: 'max-content minmax(0, 1fr)',
    columnGap: config.space.S200,
    alignItems: 'start',
  },
]);

export const ShellLineNumber = style({
  color: color.Background.OnContainer,
  opacity: 0.85,
  fontVariantNumeric: 'tabular-nums',
  textAlign: 'end',
  userSelect: 'none',
  selectors: { '&::before': { content: 'attr(data-line)' } },
});

export const ShellLineContent = style({
  minWidth: 0,
  minHeight: `${shellLineHeight}em`,
});

export const ExtensionPanelBody = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
  paddingBlockStart: config.space.S100,
});

export const ExtensionGuide = style({
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  borderRadius: config.radii.R300,
  backgroundColor: color.SurfaceVariant.Container,
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
});

export const ExtensionGuideSummary = style({
  cursor: 'pointer',
  fontWeight: 600,
  color: color.SurfaceVariant.OnContainer,
  userSelect: 'none',
  selectors: {
    '&:focus-visible': {
      outline: `2px solid ${color.Primary.Main}`,
      outlineOffset: toRem(2),
      borderRadius: config.radii.R300,
    },
  },
});

export const ExtensionGuideActions = style({
  marginBlockStart: config.space.S200,
});

export const ExtensionGuideList = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  marginBlockStart: config.space.S200,
  marginBlockEnd: 0,
  paddingInlineStart: config.space.S400,
});

export const ExtensionGuideTip = style({
  marginBlockStart: config.space.S200,
  marginBlockEnd: 0,
});
