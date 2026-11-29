import type { MatrixClient, Room } from 'matrix-js-sdk';
import {
  normalizeThreadScope,
  type ScopeGroupId,
  type ScopeRuleId,
  type ThreadScopeRules,
} from '../../event-store/threads/threadFilterScope';
import { isInSpace } from '../../matrix/state/spaceAncestors';
import type { RoomToParents } from '../../matrix/types/room';
import { attachSpaceSectionNodes, type AttachedNode } from '../../navigation/spaceSectionTree';
import { getOrderedSpaceEntries } from '../../navigation/spaceRoomSections';
import { revealDirectionControls } from '../../ui/directional';
import type { ThreadRoomItem } from './roomCatalog';

export const SCOPE_GROUP_LABELS = {
  'group:unspaced': 'allThreads.scope.unspaced',
  'group:dm': 'featureUi.homeNav.directMessages',
  'group:agent': 'featureUi.homeNav.agents',
} as const;

type RoomRule = `room:${string}`;
type SpaceRule = `space:${string}`;
type ScopeSpace = { id: SpaceRule; kind: 'space'; room: Room; children: ScopeOption[] };
type ScopeCategory = { id: ScopeGroupId; kind: 'group'; children: ScopeOption[] };
export type ScopeOption =
  { id: RoomRule; kind: 'room'; item: ThreadRoomItem } | ScopeSpace | ScopeCategory;

export type RoomScopeGroups = {
  spaces: ScopeOption[];
  categories: ScopeOption[];
  options: ReadonlyMap<ScopeRuleId, ScopeOption>;
  roomIdsByRule: ReadonlyMap<ScopeRuleId, readonly string[]>;
};

/** Display order follows the rail and its DFS branches; rule membership follows the full DAG. */
export const buildRoomScopeGroups = ({
  mx,
  spaceId,
  railSpaceIds,
  visibleRoomIds,
  parents,
  rooms,
}: {
  mx: MatrixClient;
  spaceId?: string;
  railSpaceIds: readonly string[];
  visibleRoomIds: readonly string[];
  parents: RoomToParents;
  rooms: readonly ThreadRoomItem[];
}): RoomScopeGroups => {
  const options = new Map<ScopeRuleId, ScopeOption>();
  const roomIdsByRule = new Map<ScopeRuleId, string[]>();
  const add = <T extends ScopeOption>(option: T): T => {
    options.set(option.id, option);
    roomIdsByRule.set(option.id, []);
    return option;
  };
  const orderedSpaces = getOrderedSpaceEntries(
    mx,
    spaceId ? [spaceId] : railSpaceIds,
    visibleRoomIds,
    parents
  );
  const sections = orderedSpaces.flatMap((entry) => {
    if (spaceId && entry.spaceId !== spaceId && !isInSpace(parents, entry.spaceId, spaceId))
      return [];
    const room = mx.getRoom(entry.spaceId);
    if (!room) return [];
    return [
      {
        ...entry,
        isRoot: false,
        ancestorSpaceIds: entry.spaceId === spaceId ? [] : entry.ancestorSpaceIds,
        option: add<ScopeSpace>({
          id: `space:${entry.spaceId}`,
          kind: 'space',
          room,
          children: [],
        }),
      },
    ];
  });
  const displayParents = new Map<SpaceRule, SpaceRule>();
  const buildSpace = ({
    section: { option },
    children,
  }: AttachedNode<(typeof sections)[number]>): ScopeSpace => {
    children.forEach((child) => {
      displayParents.set(child.section.option.id, option.id);
      option.children.push(buildSpace(child));
    });
    return option;
  };
  const spaces: ScopeOption[] = attachSpaceSectionNodes(sections).map(buildSpace);
  const addCategory = (id: ScopeGroupId) => add<ScopeCategory>({ id, kind: 'group', children: [] });
  const unspaced = addCategory('group:unspaced');
  const directs = addCategory('group:dm');
  const agents = addCategory('group:agent');
  const sortedRooms = [...rooms].sort((a, b) => a.name.localeCompare(b.name));
  sortedRooms.forEach((item) => {
    const { roomId } = item.room;
    const option = add({ id: `room:${roomId}`, kind: 'room', item });
    roomIdsByRule.set(option.id, [roomId]);
    const memberships = item.ancestorSpaceIds.flatMap((id) => {
      const node = options.get(`space:${id}`);
      return node?.kind === 'space' ? [node] : [];
    });
    memberships.forEach((node) => roomIdsByRule.get(node.id)?.push(roomId));

    const category =
      item.kind === 'agent-dm'
        ? agents
        : item.kind === 'dm'
          ? directs
          : !spaceId && item.ancestorSpaceIds.length === 0
            ? unspaced
            : undefined;
    if (category) {
      category.children.push(option);
      roomIdsByRule.get(category.id)?.push(roomId);
      return;
    }

    // Don't display a room both in a space and under its own sub-space on the same branch.
    const displayAncestors = new Set<SpaceRule>();
    memberships.forEach(({ id }) => {
      for (let parent = displayParents.get(id); parent; parent = displayParents.get(parent)) {
        displayAncestors.add(parent);
      }
    });
    const placements = memberships.filter(({ id }) => !displayAncestors.has(id));
    if (placements.length === 0) spaces.push(option);
    placements.forEach(({ children }) => children.push(option));
  });
  return {
    spaces,
    categories: [unspaced, directs, agents].filter(({ children }) => children.length),
    options,
    roomIdsByRule,
  };
};

/** Choose matching rooms in catalog order. An empty result is never a sentinel for "All". */
export const resolveScopeRoomIds = (
  scope: ThreadScopeRules | undefined,
  allRoomIds: readonly string[],
  roomIdsByRule: RoomScopeGroups['roomIdsByRule']
): ReadonlySet<string> => {
  const expand = (rules: readonly ScopeRuleId[] = []) =>
    new Set(rules.flatMap((id) => roomIdsByRule.get(id) ?? []));
  const included = scope?.include?.length ? expand(scope.include) : undefined;
  const excluded = expand(scope?.exclude);
  return new Set(allRoomIds.filter((id) => (!included || included.has(id)) && !excluded.has(id)));
};

export type ScopeRuleMode = keyof ThreadScopeRules;

export const removeScopeRule = (
  scope: ThreadScopeRules | undefined,
  mode: ScopeRuleMode,
  id: ScopeRuleId
) => normalizeThreadScope({ ...scope, [mode]: scope?.[mode]?.filter((rule) => rule !== id) });

export const toggleScopeRule = (
  scope: ThreadScopeRules | undefined,
  mode: ScopeRuleMode,
  id: ScopeRuleId
) => {
  if (scope?.[mode]?.includes(id)) return removeScopeRule(scope, mode, id);
  const other = mode === 'include' ? 'exclude' : 'include';
  return normalizeThreadScope({
    ...removeScopeRule(scope, other, id),
    [mode]: [...(scope?.[mode] ?? []), id],
  });
};

export const getScopeRuleLabel = (
  id: ScopeRuleId,
  options: RoomScopeGroups['options'],
  groupLabel: (group: ScopeGroupId) => string
): string => {
  if (id === 'group:unspaced' || id === 'group:dm' || id === 'group:agent') return groupLabel(id);
  const option = options.get(id);
  if (option?.kind === 'room') return option.item.badgeLabel;
  if (option?.kind === 'space')
    return revealDirectionControls(option.room.name || option.room.roomId);
  return revealDirectionControls(id.slice(id.indexOf(':') + 1));
};

export const getScopeRuleChips = (scope: ThreadScopeRules | undefined) =>
  (['include', 'exclude'] as const).flatMap((mode) =>
    (scope?.[mode] ?? []).map((id) => ({ id, mode }))
  );
