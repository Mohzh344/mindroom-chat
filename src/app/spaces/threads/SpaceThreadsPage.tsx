import { ErrorBoundary } from 'react-error-boundary';
import { useTranslation } from 'react-i18next';
import { reportBoundaryError } from '../../bug-reports/error-reporting/errorReporting';
import { useSpace } from '../../matrix/hooks/useSpace';
import { AllThreadsHeader } from '../../threads/all/AllThreadsHeader';
import { AllThreadsView } from '../../threads/all/AllThreadsView';
import { AllThreadsNotice } from '../../threads/all/AllThreadsList';
import { Page } from '../../ui/page/Page';
import * as compactCss from '../../threads/overview/CompactRoomView.css';

export function SpaceThreadsPage() {
  const space = useSpace();
  const { t } = useTranslation();
  return (
    <ErrorBoundary
      key={space.roomId}
      fallback={
        <Page>
          <AllThreadsHeader scope={{ kind: 'space', space }} showSpaceSwitcher={false} />
          <div className={compactCss.ViewPage}>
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
