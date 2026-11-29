import type { Room } from 'matrix-js-sdk';
import { AllThreadsHeader } from '../../threads/all/AllThreadsHeader';

export type SpaceThreadsHeaderProps = {
  space: Room;
  activeRoomCount?: number;
  totalRoomCount?: number;
  showSpaceSwitcher?: boolean;
};

export function SpaceThreadsHeader({
  space,
  showSpaceSwitcher = false,
  ...counts
}: SpaceThreadsHeaderProps) {
  return (
    <AllThreadsHeader
      scope={{ kind: 'space', space }}
      showSpaceSwitcher={showSpaceSwitcher}
      {...counts}
    />
  );
}
