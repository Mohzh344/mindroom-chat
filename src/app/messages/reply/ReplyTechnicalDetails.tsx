import { Fragment } from 'react';
import { useTranslation } from 'react-i18next';
import { Text } from 'folds';
import type { AiRunInfo } from '../../matrix/protocol/aiRun';
import { formatRunErrorCode } from '../agent-run/aiRunDisplay';
import * as css from './ReplyDetails.css';

export function ReplyTechnicalDetails({ info }: { info: AiRunInfo }) {
  const { t } = useTranslation();
  if (!info.modelConfig && !info.runId && !info.sessionId && !info.error) return null;
  return (
    <details>
      <Text as="summary" size="T200" priority="300" className={css.TechnicalSummary}>
        {t('mindroomUi.messages.mindroomReplyDetails.technicalDetails')}
      </Text>
      <dl className={css.TechnicalRows}>
        {(
          [
            [t('mindroomUi.messages.mindroomReplyDetails.configuredModel'), info.modelConfig],
            [t('mindroomUi.messages.mindroomReplyDetails.runId'), info.runId],
            [t('mindroomUi.messages.mindroomReplyDetails.sessionId'), info.sessionId],
            [
              t('mindroomUi.messages.runError.details.error'),
              info.error
                ? [info.error.title, formatRunErrorCode(info.error), info.error.summary]
                    .filter(Boolean)
                    .join(' · ')
                : undefined,
            ],
          ] as const
        ).map(([label, value]) =>
          value === undefined ? null : (
            <Fragment key={label}>
              <Text as="dt" size="T200" priority="300">
                {label}
              </Text>
              <Text as="dd" size="T200" className={css.Identifier}>
                {value}
              </Text>
            </Fragment>
          )
        )}
      </dl>
    </details>
  );
}
