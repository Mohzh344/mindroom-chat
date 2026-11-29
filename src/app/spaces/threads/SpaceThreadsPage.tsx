import { ErrorBoundary } from 'react-error-boundary';
import { useTranslation } from 'react-i18next';
import { reportBoundaryError } from '../../bug-reports/error-reporting/errorReporting';
import { useSpace } from '../../matrix/hooks/useSpace';
import { AllThreadsView } from '../../threads/all/AllThreadsView';
import { AllThreadsNotice } from '../../threads/all/AllThreadsList';
import { Page } from '../../ui/page/Page';
import { SpaceThreadsHeader } from './SpaceThreadsHeader';
import * as css from '../../threads/all/SpaceThreads.css';

export function SpaceThreadsPage() {
  const space = useSpace();
  const { t } = useTranslation();
  return (
    <ErrorBoundary
      key={space.roomId}
      fallback={
        <Page>
          <SpaceThreadsHeader space={space} />
          <div className={css.ThreadListScroll}>
            <AllThreadsNotice message={t('spaceThreads.error.title')} />
          </div>
        </Page>
      }
      onError={(error: unknown, info) => reportBoundaryError(error, info.componentStack)}
    >
      <AllThreadsView scope={{ kind: 'space', space }} />
    </ErrorBoundary>
  );
}
