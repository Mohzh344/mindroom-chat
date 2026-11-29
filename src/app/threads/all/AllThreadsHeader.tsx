import { Box, Icon, Icons, Text, config } from 'folds';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import type { Room } from 'matrix-js-sdk';
import { SpaceAvatar, useSpaceAvatarSrc } from '../../avatars/SpaceAvatar';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomName } from '../../matrix/hooks/useRoomMeta';
import { getCanonicalAliasOrRoomId } from '../../matrix/matrix';
import { getSpaceLobbyPath, getSpacePath, matchesIndexPath } from '../../routes/pathUtils';
import { HOME_PATH, THREADS_PATH } from '../../routes/paths';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { PageHeader } from '../../ui/page/Page';
import { PageHeaderIconLink } from '../../ui/page/PageHeaderIconLink';
import { PhoneBackButton } from '../../ui/page/PhoneBackButton';
import * as overviewCss from '../overview/RoomThreadOverview.css';
import { SpaceSwitcher } from './SpaceSwitcher';
import type { AllThreadsScope } from './roomCatalog';
import * as css from './SpaceThreads.css';

type Counts = { activeRoomCount?: number; totalRoomCount?: number };
type AllThreadsHeaderProps = Counts & {
  scope: AllThreadsScope;
  showSpaceSwitcher?: boolean;
  showBackToHome?: boolean;
  viewsMenu?: ReactNode;
};

function RoomCount({ activeRoomCount, totalRoomCount }: Counts) {
  const { t } = useTranslation();
  if (totalRoomCount === undefined || activeRoomCount === undefined) return null;
  return (
    <Text as="span" size="T200" className={css.HeaderBadge} data-space-rooms-badge="true">
      {activeRoomCount === totalRoomCount
        ? t('spaceThreads.header.roomsCount', { count: totalRoomCount })
        : t('spaceThreads.header.roomsFiltered', {
            active: activeRoomCount,
            total: totalRoomCount,
          })}
    </Text>
  );
}

function SpaceHeading({
  space,
  showSpaceSwitcher,
  ...counts
}: Counts & {
  space: Room;
  showSpaceSwitcher: boolean;
}) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  const navigate = useNavigate();
  const name = revealDirectionControls(useRoomName(space));
  const avatarSrc = useSpaceAvatarSrc(space);
  const idOrAlias = getCanonicalAliasOrRoomId(mx, space.roomId);
  const spacePath = getSpacePath(idOrAlias);
  const overviewPath = getSpaceLobbyPath(idOrAlias);
  const openedFrom =
    idOrAlias === space.roomId
      ? [overviewPath]
      : [overviewPath, getSpacePath(space.roomId), getSpaceLobbyPath(space.roomId)];
  const overviewLabel = t('sharedUi.space.overview');
  return (
    <>
      <PhoneBackButton to={spacePath} openedFrom={openedFrom} />
      <Box grow="Yes" alignItems="Center" gap="200" style={{ minInlineSize: 0 }}>
        {showSpaceSwitcher ? (
          <SpaceSwitcher scope={{ kind: 'space', space }} title={name} avatarSrc={avatarSrc} />
        ) : (
          <>
            <SpaceAvatar roomId={space.roomId} name={name} src={avatarSrc} />
            <Text size="H4" truncate {...ownDirectionLine}>
              {name}
            </Text>
          </>
        )}
        <RoomCount {...counts} />
      </Box>
      {mobile ? (
        <PageHeaderIconLink label={overviewLabel} icon={Icons.Category} to={overviewPath} />
      ) : (
        <button
          type="button"
          className={overviewCss.SortButton}
          onClick={() => void navigate(overviewPath)}
        >
          <Icon size="100" src={Icons.Category} aria-hidden="true" />
          <Text as="span" size="T200">
            {overviewLabel}
          </Text>
        </button>
      )}
    </>
  );
}

export function AllThreadsHeader({
  scope,
  showSpaceSwitcher = true,
  showBackToHome,
  viewsMenu,
  ...counts
}: AllThreadsHeaderProps) {
  const { t } = useTranslation();
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  const { pathname } = useLocation();
  return (
    <PageHeader balance={mobile}>
      <Box grow="Yes" alignItems="Center" gap="200" style={{ minInlineSize: 0 }}>
        {scope.kind === 'space' ? (
          <SpaceHeading space={scope.space} showSpaceSwitcher={showSpaceSwitcher} {...counts} />
        ) : (
          <>
            {mobile && (showBackToHome ?? matchesIndexPath(pathname, THREADS_PATH)) && (
              <PhoneBackButton to={HOME_PATH} />
            )}
            <SpaceSwitcher scope={scope} title={t('home.recent.allThreads')} />
            <RoomCount {...counts} />
          </>
        )}
      </Box>
      {viewsMenu && (
        <Box alignItems="Center" style={{ marginInlineStart: config.space.S200 }}>
          {viewsMenu}
        </Box>
      )}
    </PageHeader>
  );
}
