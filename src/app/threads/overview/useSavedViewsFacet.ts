import {
  createDefaultRoomThreadFilterState,
  projectThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import {
  canonicalFilterMatchKey,
  findMatchingSavedView,
  isCrossRoomOnlySavedView,
  stripCrossRoomFilters,
  useSavedThreadViews,
  type DeleteSavedViewResult,
  type RenameSavedViewResult,
  type SavedThreadView,
  type SaveSavedViewResult,
} from '../../event-store/threads/savedThreadViews';
import type { ThreadFilterView } from './threadFilterFacets';

export type SavedViewsControls = {
  onApplyView: (state: ThreadFilterState) => void;
  /** Read pending search from the controller when the name is submitted. */
  getCurrentViewState: () => ThreadFilterState;
};

type MatchContext = { grouped: boolean; hasMindroomAgents: boolean };
type SavedViewsContext = MatchContext & { crossRoomDsl: boolean };

export function resolveSavedViewMatch(
  views: readonly SavedThreadView[],
  state: ThreadFilterState,
  defaults: ThreadFilterState,
  context: MatchContext
) {
  const matchKey = canonicalFilterMatchKey(state, context);
  const canSave = matchKey !== canonicalFilterMatchKey(defaults, context);
  return {
    matchKey,
    canSave,
    matchedSavedView: canSave ? findMatchingSavedView(views, state, defaults, context) : undefined,
  };
}

export type SavedViewsFacet = SavedViewsContext &
  ReturnType<typeof resolveSavedViewMatch> & {
    defaultSort: Pick<ThreadFilterState, 'sortBy' | 'sortDirection'>;
    views: readonly SavedThreadView[];
    onApplyView: SavedViewsControls['onApplyView'];
    onSaveView: (name: string) => SaveSavedViewResult;
    onRenameView: (id: string, name: string) => RenameSavedViewResult;
    onDeleteView: (id: string) => DeleteSavedViewResult;
  };

export function useSavedViewsFacet(
  controls: SavedViewsControls | undefined,
  state: ThreadFilterState,
  view: ThreadFilterView,
  context: SavedViewsContext
): SavedViewsFacet | undefined {
  const { views, saveView, renameView, deleteView } = useSavedThreadViews();
  if (!controls) return undefined;
  const defaults = createDefaultRoomThreadFilterState(view);
  const project = (filter: ThreadFilterState) =>
    context.crossRoomDsl
      ? filter
      : projectThreadFilterState(stripCrossRoomFilters(filter), context.hasMindroomAgents, {
          normalizeStatusMode: true,
        });
  const visibleViews = context.crossRoomDsl
    ? views
    : views
        .filter((view) => !isCrossRoomOnlySavedView(view, defaults))
        .map((view) => ({ ...view, state: project(view.state) }));
  return {
    ...context,
    ...resolveSavedViewMatch(visibleViews, project(state), defaults, context),
    defaultSort: { sortBy: defaults.sortBy, sortDirection: defaults.sortDirection },
    views: visibleViews,
    onApplyView: (filter) => controls.onApplyView(project(filter)),
    onSaveView: (name) => saveView(name, controls.getCurrentViewState()),
    onRenameView: renameView,
    onDeleteView: deleteView,
  };
}
