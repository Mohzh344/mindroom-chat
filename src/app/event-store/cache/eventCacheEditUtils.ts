import { EventTimelineSet, IEvent, MatrixEvent, RelationType, Room } from 'matrix-js-sdk';
import { Relations } from 'matrix-js-sdk/lib/models/relations';
import {
  cloneRawEvent,
  getSerializedRelationEvent,
  isSameSenderEditEvent,
} from '../../matrix/editEvent';
import { getLatestEdit, isEventOrderedAfter } from '../../matrix/room';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import { countCacheProbe } from './cacheProbe';
import {
  collectKnownRedactedEventIds,
  createIsKnownRedacted,
  stripRedactedRelationsFromRawEvent,
} from '../../matrix/eventRevision';

export type RedactedRelationTarget = {
  eventId: string;
  eventType: string;
  parentEventId: string;
  relationType: string;
};

const setSerializedReplacement = (
  targetRawEvent: Partial<IEvent>,
  replacementRawEvent: Partial<IEvent>,
  clone = true
): Partial<IEvent> => {
  const unsigned =
    targetRawEvent.unsigned && typeof targetRawEvent.unsigned === 'object'
      ? { ...targetRawEvent.unsigned }
      : {};
  const aggregatedRelations =
    unsigned['m.relations'] && typeof unsigned['m.relations'] === 'object'
      ? { ...(unsigned['m.relations'] as Record<string, unknown>) }
      : {};

  aggregatedRelations[RelationType.Replace] = clone
    ? cloneRawEvent(replacementRawEvent)
    : replacementRawEvent;
  unsigned['m.relations'] = aggregatedRelations;
  return {
    ...targetRawEvent,
    unsigned: unsigned,
  };
};

const getTargetEventId = (mEvent: MatrixEvent): string | undefined =>
  mEvent.getRelation()?.event_id;

const getLatestEvent = (events: MatrixEvent[]): MatrixEvent | undefined =>
  events.reduce<MatrixEvent | undefined>((latest, mEvent) => {
    if (!latest) return mEvent;
    return isEventOrderedAfter(mEvent, latest) ? mEvent : latest;
  }, undefined);

const getRedactedRelationTarget = (mEvent: MatrixEvent): RedactedRelationTarget | undefined => {
  const eventId: string | undefined = mEvent.getId();
  const eventType = mEvent.getType();
  const relation = mEvent.getRelation();

  if (!eventId || !eventType || !relation?.event_id || !relation.rel_type) {
    return undefined;
  }

  return {
    eventId,
    eventType,
    parentEventId: relation.event_id,
    relationType: relation.rel_type,
  };
};

export const collectRedactedRelationTargetsFromLookup = (
  events: MatrixEvent[],
  relationLookupEvents: MatrixEvent[] = []
): RedactedRelationTarget[] => {
  const relationLookupById = new Map<string, MatrixEvent>();
  relationLookupEvents.forEach((mEvent) => {
    const eventId = mEvent.getId();
    if (eventId) {
      relationLookupById.set(eventId, mEvent);
    }
  });

  return events.reduce<RedactedRelationTarget[]>((targets, mEvent) => {
    if (!mEvent.isRedacted()) return targets;

    const directTarget = getRedactedRelationTarget(mEvent);
    if (directTarget) {
      targets.push(directTarget);
      return targets;
    }

    const lookupEvent = mEvent.getId() ? relationLookupById.get(mEvent.getId()!) : undefined;
    const lookupTarget = lookupEvent ? getRedactedRelationTarget(lookupEvent) : undefined;
    if (lookupTarget) {
      targets.push(lookupTarget);
    }
    return targets;
  }, []);
};

/** Whether `redaction` still names `target`: one the room rejected names none (Room.rejectRedaction, SDK patch). */
const mayRedact = (room: Room, redaction: MatrixEvent, target: MatrixEvent): boolean =>
  (room.findEventById(redaction.getId() ?? '') ?? redaction).getAssociatedId() === target.getId();

export const applyCachedRedactions = (
  room: Room,
  events: MatrixEvent[]
): RedactedRelationTarget[] => {
  const redactionEventsByTarget = new Map<string, MatrixEvent[]>();
  const eventById = new Map<string, MatrixEvent>();
  const redactedRelationTargets: RedactedRelationTarget[] = [];

  events.forEach((mEvent) => {
    const eventId = mEvent.getId();
    if (eventId) {
      eventById.set(eventId, mEvent);
    }

    if (!mEvent.isRedaction()) return;
    const targetEventId = mEvent.getAssociatedId();
    if (!targetEventId) return;

    const currentRedactions = redactionEventsByTarget.get(targetEventId) ?? [];
    currentRedactions.push(mEvent);
    redactionEventsByTarget.set(targetEventId, currentRedactions);
  });

  redactionEventsByTarget.forEach((redactionEvents, targetEventId) => {
    const targetEvent = eventById.get(targetEventId);
    if (!targetEvent) return;

    // An already-redacted instance keeps its existing redaction. Redaction
    // is idempotent — re-applying a different cached redaction would only
    // churn `redacted_because` metadata away from whatever the live
    // timeline attached (cached state never wins over the instance's
    // current state, invariant I2). This also covers the reload case: a
    // target persisted while redacted carries `unsigned.redacted_because`
    // in its record, so hydration reconstructs it as redacted and returns
    // here. The pick below therefore only runs when NO ground truth about
    // the live-attached redaction exists (standalone redaction records
    // whose target record predates the redaction). Live SDK semantics for
    // duplicate redactions are last-arrival-wins and arrival order is not
    // recoverable from cache, so the D12 ordering is a deterministic proxy
    // for it; any tied redaction prunes the target identically — only the
    // `redacted_because` metadata differs, and no choice available at
    // hydration time can be more faithful.
    if (targetEvent.isRedacted()) return;

    const latestRedaction = getLatestEvent(
      redactionEvents.filter((redaction) => mayRedact(room, redaction, targetEvent))
    );
    if (!latestRedaction) return;

    const relationTarget = getRedactedRelationTarget(targetEvent);
    if (relationTarget) redactedRelationTargets.push(relationTarget);

    targetEvent.makeRedacted(latestRedaction, room, false);
  });

  return redactedRelationTargets;
};

type IsKnownRedactedEvent = (event: MatrixEvent) => boolean;

const isRedactedEvent: IsKnownRedactedEvent = (event) => event.isRedacted();

export const applyCachedReplaceRelations = (
  events: MatrixEvent[],
  isKnownRedacted: IsKnownRedactedEvent = isRedactedEvent
): void => {
  const editEventsByTarget = new Map<string, MatrixEvent[]>();
  const eventById = new Map<string, MatrixEvent>();

  events.forEach((mEvent) => {
    const eventId = mEvent.getId();
    if (eventId) {
      eventById.set(eventId, mEvent);
    }

    if (mEvent.getRelation()?.rel_type !== RelationType.Replace) return;
    const targetEventId = getTargetEventId(mEvent);
    if (!targetEventId) return;

    const currentEditEvents = editEventsByTarget.get(targetEventId) ?? [];
    currentEditEvents.push(mEvent);
    editEventsByTarget.set(targetEventId, currentEditEvents);
  });

  editEventsByTarget.forEach((editEvents, targetEventId) => {
    const targetEvent = eventById.get(targetEventId);
    if (!targetEvent) return;

    let replacingEvent = targetEvent.replacingEvent();
    if (replacingEvent && isKnownRedacted(replacingEvent)) {
      targetEvent.makeReplaced();
      replacingEvent = null;
    }
    const validEditEvents = editEvents.filter((editEvent) => !isKnownRedacted(editEvent));
    const candidateEvents = replacingEvent ? [replacingEvent, ...validEditEvents] : validEditEvents;
    const latestEdit = getLatestEdit(targetEvent, candidateEvents);

    if (!latestEdit || latestEdit === replacingEvent) {
      // Applier counters: see cacheProbe.ts.
      if (!latestEdit) {
        countCacheProbe('applierMakeReplacedNoLatestEdit');
      } else {
        countCacheProbe('applierMakeReplacedLatestEqualsCurrent');
      }
      return;
    }
    targetEvent.makeReplaced(latestEdit);
    countCacheProbe('applierMakeReplacedFired');
  });
};

export const applySerializedCachedReplaceRelations = (
  events: MatrixEvent[],
  isKnownRedacted: IsKnownRedactedEvent = isRedactedEvent
): void => {
  events.forEach((targetEvent) => {
    const serializedReplacementCandidate = getSerializedRelationEvent(
      targetEvent,
      RelationType.Replace
    );
    const serializedReplacement = isSameSenderEditEvent(targetEvent, serializedReplacementCandidate)
      ? serializedReplacementCandidate
      : undefined;
    let existingReplacement = targetEvent.replacingEvent() ?? undefined;
    // Also an edit the app hides while it cannot decrypt it, which would show once it decrypts.
    const appliedEdit = getAppliedEdit(targetEvent);
    if (appliedEdit && isKnownRedacted(appliedEdit)) {
      targetEvent.makeReplaced();
      existingReplacement = undefined;
    }
    if (!serializedReplacement || isKnownRedacted(serializedReplacement)) return;

    const latestEdit = getLatestEdit(
      targetEvent,
      [existingReplacement, serializedReplacement].filter(
        (mEvent): mEvent is MatrixEvent => !!mEvent
      )
    );

    if (!latestEdit || latestEdit === existingReplacement) return;
    targetEvent.makeReplaced(latestEdit);
  });
};

export const aggregateCachedRelationEvents = (
  events: MatrixEvent[],
  timelineSets: Array<EventTimelineSet | undefined>,
  seenRelationEventIds?: Set<string>,
  redactedRelationTargets?: RedactedRelationTarget[]
): void => {
  const uniqueTimelineSets = Array.from(
    new Set(timelineSets.filter((timelineSet): timelineSet is EventTimelineSet => !!timelineSet))
  );
  if (uniqueTimelineSets.length === 0) return;

  reconcileRelationEventsWithAggregation(
    events,
    uniqueTimelineSets.map((timelineSet) => ({ relations: timelineSet.relations, timelineSet })),
    seenRelationEventIds,
    redactedRelationTargets
  );
};

type RelationAggregationTarget = {
  relations: {
    getChildEventsForEvent: EventTimelineSet['relations']['getChildEventsForEvent'];
    aggregateChildEvent: (event: MatrixEvent, timelineSet?: EventTimelineSet) => void;
  };
  timelineSet?: EventTimelineSet;
};

const removeMatchingAggregatedRelationEvent = (
  relations: Relations | undefined,
  eventId: string | undefined
): void => {
  if (!relations || !eventId) return;

  const existingEvent = relations
    .getRelations()
    .find((relationEvent) => relationEvent.getId() === eventId);
  if (!existingEvent) return;

  void relations.removeEvent(existingEvent);
};

export const reconcileRelationEventsWithAggregation = (
  events: MatrixEvent[],
  aggregationTargets: Array<RelationAggregationTarget | undefined>,
  seenRelationEventIds?: Set<string>,
  redactedRelationTargets: RedactedRelationTarget[] = []
): void => {
  const targets = aggregationTargets.filter(
    (target): target is RelationAggregationTarget => !!target
  );
  if (targets.length === 0) return;

  redactedRelationTargets.forEach(({ eventId, eventType, parentEventId, relationType }) => {
    targets.forEach(({ relations }) => {
      removeMatchingAggregatedRelationEvent(
        relations.getChildEventsForEvent(parentEventId, relationType, eventType),
        eventId
      );
    });
    seenRelationEventIds?.add(eventId);
  });

  events.forEach((mEvent) => {
    const relation = mEvent.getRelation();
    if (!relation) return;

    const eventId = mEvent.getId();
    if (mEvent.isRedacted()) {
      targets.forEach(({ relations }) => {
        removeMatchingAggregatedRelationEvent(
          relations.getChildEventsForEvent(
            relation.event_id!,
            relation.rel_type!,
            mEvent.getType()
          ),
          eventId
        );
      });
      if (eventId) {
        seenRelationEventIds?.add(eventId);
      }
      return;
    }

    if (eventId && seenRelationEventIds?.has(eventId)) return;

    targets.forEach(({ relations, timelineSet }) => {
      relations.aggregateChildEvent(mEvent, timelineSet);
    });

    if (eventId) {
      seenRelationEventIds?.add(eventId);
    }
  });
};

export const hydrateCachedEvents = ({
  room,
  events,
  timelineSets,
  seenRelationEventIds,
}: {
  room: Room;
  events: MatrixEvent[];
  timelineSets?: Array<EventTimelineSet | undefined>;
  seenRelationEventIds?: Set<string>;
}): RedactedRelationTarget[] => {
  const redactedRelationTargets = applyCachedRedactions(room, events);
  const rawEvents = events.map((event) => event.event);
  // `applyCachedRedactions` has already applied every in-batch redaction, so
  // `collectKnownRedactedEventIds` now sees the same `unsigned.redacted_because`
  // that a manual `events.forEach(event.isRedacted())` pass would surface, plus
  // the raw `m.room.redaction` records (including v11 `content.redacts`) and
  // the live-room lookups for embedded relation targets.
  const redactedEventIds = collectKnownRedactedEventIds(room, rawEvents);

  events.forEach((event) => {
    const rawEvent = event.event;
    const prunedRawEvent = stripRedactedRelationsFromRawEvent(rawEvent, redactedEventIds);
    if (prunedRawEvent !== rawEvent) event.setUnsigned(prunedRawEvent.unsigned ?? {});
  });
  const isKnownRedacted = createIsKnownRedacted(room, redactedEventIds);
  applyCachedReplaceRelations(events, isKnownRedacted);
  applySerializedCachedReplaceRelations(events, isKnownRedacted);
  if (timelineSets) {
    aggregateCachedRelationEvents(
      events,
      timelineSets,
      seenRelationEventIds,
      redactedRelationTargets
    );
  }
  return redactedRelationTargets;
};

/**
 * ISSUE-207 P1.4 (finding F5, decision D5): standalone same-sender `m.replace`
 * events are excluded from the serialized output. Their content is bundled
 * into the target record via `setSerializedReplacement` below, so persisting
 * them as their own cache records would just duplicate storage (a message
 * streamed with N edits used to leave ~N+1 records). Cross-sender replaces
 * are still emitted so hydration can decide what to do with them.
 */
export const isStandaloneSameSenderReplace = (
  mEvent: MatrixEvent,
  eventsById: Map<string, MatrixEvent>
): boolean => {
  const relation = mEvent.getRelation();
  if (relation?.rel_type !== RelationType.Replace) return false;
  const targetEventId = relation.event_id;
  if (!targetEventId) return false;
  const targetEvent = eventsById.get(targetEventId);
  if (!targetEvent) return false;
  return targetEvent.getSender() === mEvent.getSender();
};

export const serializeEventsForCache = (
  room: Room,
  events: MatrixEvent[],
  options?: { clone?: boolean }
): Partial<IEvent>[] => {
  const clone = options?.clone ?? true;
  hydrateCachedEvents({ room, events });
  // SDK pending status is not part of the wire event. Keep the previous durable
  // row until confirmation, rather than replay a local revision as server truth.
  const confirmedEvents = events.filter(
    (event) => !event.status && !event.replacingEvent()?.status
  );

  const serializedEvents = new Map<string, Partial<IEvent>>();
  const eventById = new Map<string, MatrixEvent>();

  confirmedEvents.forEach((mEvent) => {
    const eventId = mEvent.getId();
    if (eventId) {
      eventById.set(eventId, mEvent);
    }
  });

  confirmedEvents.forEach((mEvent) => {
    const eventId = mEvent.getId();
    const rawEvent = mEvent.event as Partial<IEvent> | undefined;
    if (!eventId || !rawEvent) return;

    if (isStandaloneSameSenderReplace(mEvent, eventById)) return;

    serializedEvents.set(eventId, clone ? cloneRawEvent(rawEvent) : rawEvent);
  });

  eventById.forEach((mEvent, eventId) => {
    const replacingEvent = mEvent.replacingEvent();
    if (!replacingEvent || replacingEvent.getSender() !== mEvent.getSender()) return;

    const targetRawEvent = serializedEvents.get(eventId);
    const replacementRawEvent = replacingEvent.event as Partial<IEvent> | undefined;
    if (!targetRawEvent || !replacementRawEvent) return;

    serializedEvents.set(
      eventId,
      setSerializedReplacement(targetRawEvent, replacementRawEvent, clone)
    );
  });

  return Array.from(serializedEvents.values());
};
