import { createElement } from 'react';
import {
  IconBrandAws,
  IconBrandAzure,
  IconBrandGoogle,
  IconBrandMeta,
  IconBrandOpenai,
  IconRobot,
  IconSparkles,
  TablerIcon,
} from '@tabler/icons-react';
import { iconSizeStyle } from './iconSize';

export { iconSizeStyle } from './iconSize';

const ANTHROPIC_ICON_PATH =
  'M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5528h3.7442L10.5363 3.5409Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z';
const CLAUDE_MODEL_ID_PATTERN = /(?:^|[./:])claude-/;
const GEMINI_MODEL_ID_PATTERN = /(?:^|[./:])gemini-/;
// The makers a router such as OpenRouter names before a model (`openai/gpt-6-sol`).
const VENDOR_ICONS = new Map<string, TablerIcon>([
  ['openai', IconBrandOpenai],
  ['meta-llama', IconBrandMeta],
]);

const vendorIcon = (id: string): TablerIcon | undefined => {
  const slash = id.indexOf('/');
  return slash > 0 ? VENDOR_ICONS.get(id.slice(0, slash)) : undefined;
};

const isAnthropicModel = (provider?: string, id?: string): boolean => {
  const normalizedProvider = provider?.toLowerCase() ?? '';
  const normalizedId = id?.toLowerCase() ?? '';
  return (
    normalizedProvider.includes('anthropic') ||
    normalizedProvider.includes('claude') ||
    CLAUDE_MODEL_ID_PATTERN.test(normalizedId)
  );
};

const getProviderIcon = (provider?: string, id?: string): TablerIcon => {
  const normalizedProvider = provider?.toLowerCase() ?? '';
  const normalizedId = id?.toLowerCase() ?? '';
  if (GEMINI_MODEL_ID_PATTERN.test(normalizedId)) return IconBrandGoogle;
  const vendor = vendorIcon(normalizedId);
  if (vendor) return vendor;
  if (normalizedProvider.includes('openai') || normalizedProvider.includes('codex')) {
    return IconBrandOpenai;
  }
  if (normalizedProvider.includes('google') || normalizedProvider.includes('gemini')) {
    return IconBrandGoogle;
  }
  if (normalizedProvider.includes('meta')) return IconBrandMeta;
  if (normalizedProvider.includes('bedrock') || normalizedProvider.includes('aws')) {
    return IconBrandAws;
  }
  if (normalizedProvider.includes('azure')) return IconBrandAzure;
  if (normalizedProvider.includes('ollama') || normalizedProvider.includes('local')) {
    return IconRobot;
  }
  return IconSparkles;
};

export function ProviderModelIcon({
  provider,
  id,
  size,
  className,
}: {
  provider?: string;
  id?: string;
  size: number;
  className?: string;
}) {
  if (isAnthropicModel(provider, id)) {
    return (
      <svg
        className={className}
        width={size}
        height={size}
        style={iconSizeStyle(size)}
        viewBox="0 0 24 24"
        fill="currentColor"
        focusable="false"
        aria-hidden="true"
      >
        <path d={ANTHROPIC_ICON_PATH} />
      </svg>
    );
  }

  return createElement(getProviderIcon(provider, id), {
    className,
    size,
    style: iconSizeStyle(size),
    stroke: 1.8,
    'aria-hidden': 'true',
  });
}
