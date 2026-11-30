import { useTranslation } from 'react-i18next';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { isolateInSentence } from '../ui/directional';
import { TipButton } from '../ui/TipButton';
import { TypingDots } from '../ui/TypingDots';
import * as css from './InlineTyping.css';

export function InlineTyping({ names }: { names: readonly string[] }) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const single = names.length === 1;
  const Label = single ? 'b' : 'span';
  const list = new Intl.ListFormat(language)
    .formatToParts(names)
    .map(({ type, value }) => (type === 'element' ? isolateInSentence(value) : value))
    .join('');
  const message = t(
    single ? 'featureUi.room.typing.statusSingle' : 'featureUi.room.typing.statusMultiple',
    { names: list }
  );
  return (
    <span
      className={css.InlineTyping}
      data-inline-typing=""
      data-typing-count={single ? undefined : names.length}
    >
      <TipButton className={css.Trigger} tip={message} align="Start">
        <TypingDots />
        <Label dir={single ? 'auto' : undefined} className={single ? css.Name : undefined}>
          {single ? names[0] : t('featureUi.room.typing.inlineCount', { count: names.length })}
        </Label>
      </TipButton>
      <span className={css.VisuallyHidden} role="status">
        {message}
      </span>
    </span>
  );
}
