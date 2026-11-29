import { Avatar, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { RoomAvatar, RoomIcon } from '../../avatars/RoomAvatar';
import { SpaceAvatar } from '../../avatars/SpaceAvatar';
import type {
  ScopeRuleId,
  ThreadScopeRules,
} from '../../event-store/threads/roomThreadOverviewModel';
import { nameInitials } from '../../lib/common';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { getDirectPartnerId, getDirectRoomAvatarUrl, getRoomAvatarUrl } from '../../matrix/room';
import { ownDirectionLine } from '../../ui/directional';
import {
  ThreadFilterDropdown,
  ThreadFilterPanel,
  type ThreadFilterOption,
} from '../overview/ThreadFilterDropdown';
import * as css from '../overview/ThreadFilterDropdown.css';
import {
  getScopeRuleChips,
  getScopeRuleLabel,
  SCOPE_GROUP_LABELS,
  type RoomScopeGroups,
  type ScopeOption,
  type ScopeRuleMode,
} from './roomScopeGroups';

export function ScopeRoomFilter({
  appWide,
  groups,
  rules,
  roomCounts,
  onToggle,
  onClear,
}: {
  appWide: boolean;
  groups: RoomScopeGroups;
  rules?: ThreadScopeRules;
  roomCounts: ReadonlyMap<string, number>;
  onToggle: (id: ScopeRuleId, mode: ScopeRuleMode) => void;
  onClear: () => void;
}) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const authenticated = useMediaAuthentication();
  const chips = getScopeRuleChips(rules);
  const nameOf = (id: ScopeRuleId) =>
    getScopeRuleLabel(id, groups.options, (group) => t(SCOPE_GROUP_LABELS[group]));
  const single =
    chips.length === 1 && chips[0]?.mode === 'include' ? nameOf(chips[0].id) : undefined;
  const label = t(appWide ? 'thread.filters.scope' : 'spaceThreads.roomFilter.label');
  const ariaLabel = t(appWide ? 'allThreads.scope.ariaLabel' : 'spaceThreads.roomFilter.ariaLabel');

  const avatarOf = (option: ScopeOption, name: string) => {
    if (option.kind === 'group') return null;
    if (option.kind === 'space') {
      const { room } = option;
      return (
        <SpaceAvatar
          roomId={room.roomId}
          name={name}
          src={getRoomAvatarUrl(mx, room, 96, authenticated)}
          compact
          alt=""
        />
      );
    }
    const { room, kind } = option.item;
    const direct = kind !== 'room';
    return (
      <Avatar size="200" radii="400">
        <RoomAvatar
          roomId={room.roomId}
          fallbackId={direct ? getDirectPartnerId(room) : undefined}
          src={
            direct
              ? getDirectRoomAvatarUrl(mx, room, 96, authenticated)
              : getRoomAvatarUrl(mx, room, 96, authenticated)
          }
          alt=""
          renderFallback={() =>
            direct ? (
              <Text as="span" size="H6">
                {nameInitials(option.item.name)}
              </Text>
            ) : (
              <RoomIcon size="100" joinRule={room.getJoinRule?.()} />
            )
          }
        />
      </Avatar>
    );
  };

  return (
    <ThreadFilterDropdown
      name="room"
      label={label}
      value={single}
      count={chips.length}
      ariaLabel={
        appWide
          ? ariaLabel
          : single
            ? t('spaceThreads.roomFilter.ariaLabelOne', { room: single })
            : chips.length
              ? t('spaceThreads.roomFilter.ariaLabelActive', { number: chips.length })
              : ariaLabel
      }
    >
      <ThreadFilterPanel
        name="room"
        optionAttribute="data-room-option"
        label={ariaLabel}
        searchLabel={t('allThreads.scope.search')}
        noMatchLabel={t('allThreads.scope.noMatch')}
        onToggle={(id) => onToggle(id as ScopeRuleId, 'include')}
        onClear={chips.length ? onClear : undefined}
        options={(query) => {
          const needle = query.trim().toLocaleLowerCase();
          const walk = (
            option: ScopeOption,
            depth: number,
            parentKey: string,
            reveal: boolean
          ): ThreadFilterOption[] => {
            const { id, kind } = option;
            const key = `${parentKey}/${id}`;
            const name = nameOf(id);
            const alias = kind === 'room' ? option.item.room.getCanonicalAlias?.() : undefined;
            const matches =
              reveal ||
              name.toLocaleLowerCase().includes(needle) ||
              Boolean(alias?.toLocaleLowerCase().includes(needle));
            const children =
              kind === 'room'
                ? []
                : option.children.flatMap((child) => walk(child, depth + 1, key, matches));
            if (!matches && children.length === 0) return [];
            const count =
              groups.roomIdsByRule
                .get(id)
                ?.reduce((sum, roomId) => sum + (roomCounts.get(roomId) ?? 0), 0) ?? 0;
            return [
              {
                id,
                key,
                rowAttribute:
                  kind === 'space'
                    ? 'data-subspace-option'
                    : kind === 'group'
                      ? 'data-scope-group-option'
                      : undefined,
                rowValue:
                  kind === 'room'
                    ? option.item.room.roomId
                    : kind === 'space'
                      ? option.room.roomId
                      : id,
                groupHeader: kind !== 'room',
                indent: depth,
                checkboxLabel: t('allThreads.scope.include', { name }),
                checked: rules?.include?.includes(id) ?? false,
                excludeButton: {
                  label: t('allThreads.scope.exclude', { name }),
                  pressed: rules?.exclude?.includes(id) ?? false,
                  onToggle: () => onToggle(id, 'exclude'),
                },
                count,
                content: (
                  <>
                    {avatarOf(option, name)}
                    <Text as="span" size="T300" truncate className={css.Name} {...ownDirectionLine}>
                      {name}
                    </Text>
                  </>
                ),
              },
              ...children,
            ];
          };
          const spaces = groups.spaces.flatMap((option) => walk(option, 0, '', false));
          if (appWide && spaces[0]) spaces[0].sectionLabel = t('commandPalette.sections.spaces');
          return [...spaces, ...groups.categories.flatMap((option) => walk(option, 0, '', false))];
        }}
      />
    </ThreadFilterDropdown>
  );
}
