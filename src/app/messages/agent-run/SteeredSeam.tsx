import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import * as css from './SteeredSeam.css';

export function SteeredSeam() {
  const { t } = useTranslation();
  return (
    <div className={css.Seam} data-steered-seam="">
      <Icon
        className={css.Icon}
        src={Icons.ArrowGoRight}
        size="50"
        data-directional="true"
        aria-hidden
      />
      <span>{t('mindroomUi.messages.midTurn.steeredSeam')}</span>
      <span className={css.Rule} aria-hidden />
    </div>
  );
}
