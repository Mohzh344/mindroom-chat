import { useEffect, useMemo, useRef, useState } from 'react';
import classNames from 'classnames';
import { useAtomValue, useSetAtom } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import {
  AuthenticationCancelled,
  useAuthenticatedAction,
} from '../account/uia/useAuthenticatedAction';
import type { UiaRunner } from '../account/watch/connectWatch';
import type { DesktopAccessSnapshot } from '../lib/desktopBridge';
import { errorMessage } from '../lib/errorMessage';
import { isDesktopAccessAvailable } from '../lib/nativeShell';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { desktopAccessModalAtom } from '../navigation/desktopAccessModal';
import { settingsModalAtom } from '../navigation/settingsModal';
import { SettingsPages } from '../navigation/settingsPages';
import { Modal500 } from '../ui/Modal500';
import {
  accessibleAgents,
  requireOwnedPairedController,
  useAgentOwnership,
} from './agentOwnership';
import { BrowserPairSection } from './BrowserPairSection';
import { ChooseLimitsForm, type ChooseLimitsResult } from './ChooseLimitsForm';
import {
  activeDesktopAccountKey,
  disconnectAgentFromThisMac,
  pairAgentOnThisMac,
  updateDesktopAccessLimits,
  unwrapDesktopResult,
  useDesktopAccessSnapshot,
  type DesktopPairingStep,
} from './desktopAccessController';
import {
  controllerNeedsReconnectForFullAccess,
  extractAgentName,
  findPairedController,
  resolveMemberDisplayName,
  resolveRoomAgents,
  roomDesktopAgentCandidates,
  useDesktopT,
  type RoomAgentMember,
  type RoomMindroomAgent,
} from './desktopAccessHelpers';
import { DesktopAccessModalHeader } from './DesktopAccessModalHeader';
import {
  desktopAccessProgressText,
  DesktopAccessAgentPicker,
  DesktopAccessBlocked,
  DesktopAccessConsent,
  DesktopAccessManage,
} from './DesktopAccessModalViews';
import * as css from './desktopAccess.css';

let browserSettingsRequestSeq = 0;

export type DesktopAccessModalProps = {
  mx: MatrixClient;
  agent?: RoomMindroomAgent;
  members?: readonly RoomAgentMember[];
  resumeControllerKey?: string;
  runUia: UiaRunner;
  onClose: () => void;
  onLimitsOpenChange?: (open: boolean) => void;
};

/** 2-click Mac Computer Access consent sheet, multi-agent picker, limits editor, and browser relay. */
export function DesktopAccessModal({
  mx,
  agent,
  members = [],
  resumeControllerKey,
  runUia,
  onClose,
  onLimitsOpenChange,
}: DesktopAccessModalProps) {
  const dt = useDesktopT();
  const setSettingsModal = useSetAtom(settingsModalAtom);
  const desktopAvailable = isDesktopAccessAvailable();
  const accountKey = activeDesktopAccountKey(mx);
  const { snapshot, deviceSnapshot, loading, applySnapshot } = useDesktopAccessSnapshot({
    accountKey,
    pollAccessibility: desktopAvailable,
  });
  const [selectedAgent, setSelectedAgent] = useState<RoomMindroomAgent>();
  const [relayTarget, setRelayTarget] = useState<RoomMindroomAgent>();
  const [limitsMode, setLimitsMode] = useState<'edit' | 'resume' | null>(
    resumeControllerKey === undefined ? null : 'resume'
  );
  const [justPaired, setJustPaired] = useState(false);
  const [step, setStep] = useState<DesktopPairingStep | null>(null);
  const [busyAction, setBusyAction] = useState<'pair' | 'update' | 'disconnect' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    []
  );

  const requesterId = mx.getUserId() ?? undefined;
  const ownership = useAgentOwnership(mx, agent ? [agent] : members);
  const agents = agent
    ? [{ ...agent, agentName: ownership.owned?.get(agent.userId)?.agentName ?? agent.agentName }]
    : resolveRoomAgents(members, requesterId, { owned: ownership.owned, snapshot });
  const availableAgents = accessibleAgents(agents, ownership.owned, snapshot, requesterId);
  const defaultAgent =
    (agents.length === 1 ? agents[0] : undefined) ??
    (ownership.kind === 'ready' && availableAgents.length === 1 ? availableAgents[0] : undefined);
  // An inconclusive check can hide a hosted agent from discovery, but must not erase its draft.
  const verifyingLimits = limitsMode !== null && ownership.kind !== 'ready';
  const activeAgent =
    relayTarget ??
    (selectedAgent
      ? (agents.find(({ userId }) => userId === selectedAgent.userId) ??
        (verifyingLimits ? selectedAgent : undefined))
      : defaultAgent);
  const ownedAgent = activeAgent && ownership.owned?.get(activeAgent.userId);
  const pairedController = activeAgent
    ? findPairedController(snapshot, activeAgent.userId, requesterId, resumeControllerKey)
    : undefined;
  const needsReconnectForFull =
    !!pairedController && controllerNeedsReconnectForFullAccess(pairedController);
  const unavailable =
    desktopAvailable && !accountKey
      ? dt('featureUi.desktopAccess.settings.notSignedIn', 'Not signed in')
      : deviceSnapshot && deviceSnapshot.availability !== 'available'
        ? deviceSnapshot.helperError ||
          dt(
            'featureUi.desktopAccess.unavailable.description',
            'Mac Computer Access is not available on this device.'
          )
        : undefined;
  const limitsOpen = Boolean(
    limitsMode &&
    activeAgent &&
    (ownedAgent || verifyingLimits) &&
    !unavailable &&
    (!resumeControllerKey || pairedController)
  );
  useEffect(() => {
    onLimitsOpenChange?.(limitsOpen);
    if (!limitsOpen && limitsMode === 'edit') setLimitsMode(null);
  }, [limitsMode, limitsOpen, onLimitsOpenChange]);
  const busy = busyAction !== null;

  const handleClose = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    onClose();
  };

  const openBrowserSettings = () => {
    handleClose();
    browserSettingsRequestSeq += 1;
    setSettingsModal({
      initialPage: SettingsPages.ThisMacPage,
      initialSetting: 'thisMacBrowserControl',
      requestId: `desktop-access:browser-control:${browserSettingsRequestSeq}`,
    });
  };

  const runPair = async (mode: 'full' | 'restricted', limits?: ChooseLimitsResult['limits']) => {
    if (!activeAgent || !ownedAgent || unavailable) return;
    setSelectedAgent(activeAgent);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setBusyAction('pair');
    setError(null);
    setStep('requesting_offer');
    try {
      const next = await pairAgentOnThisMac(
        mx,
        {
          agentUserId: activeAgent.userId,
          agentName: activeAgent.agentName,
          mode,
          ...(limits ? { limits } : {}),
        },
        runUia,
        setStep,
        controller.signal
      );
      if (controller.signal.aborted) return;
      applySnapshot(next);
      setLimitsMode(null);
      setJustPaired(true);
    } catch (cause) {
      if (cause instanceof AuthenticationCancelled || controller.signal.aborted) return;
      setError(errorMessage(cause));
    } finally {
      setStep(null);
      setBusyAction(null);
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const runMutation = async (
    kind: 'update' | 'disconnect',
    fn: () => Promise<DesktopAccessSnapshot>,
    onSuccess?: () => void
  ) => {
    setBusyAction(kind);
    setError(null);
    try {
      applySnapshot(await fn());
      onSuccess?.();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const updateLimits = (
    mode: 'full' | 'restricted',
    limits?: ChooseLimitsResult['limits'],
    onSuccess?: () => void
  ) => {
    if (!accountKey || !activeAgent || !ownedAgent || !pairedController || unavailable) return;
    void runMutation(
      'update',
      async () => {
        await requireOwnedPairedController(mx, snapshot, pairedController).catch(
          (cause: unknown) => {
            ownership.retry();
            throw cause;
          }
        );
        return unwrapDesktopResult(
          await updateDesktopAccessLimits(
            {
              controllerKey: pairedController.controller_key,
              agentName: pairedController.allowed_agent_names[0] ?? activeAgent.agentName,
              mode,
              ...limits,
            },
            accountKey
          )
        );
      },
      onSuccess
    );
  };

  const handleSaveLimits = (result: ChooseLimitsResult) => {
    if (!activeAgent || !ownedAgent || unavailable) return;
    if (!pairedController || (result.mode === 'full' && needsReconnectForFull)) {
      void runPair(result.mode, result.limits);
      return;
    }
    updateLimits(result.mode, result.limits, () => setLimitsMode(null));
  };

  const loadingLabel = dt(
    'featureUi.desktopAccess.ownership.loading',
    'Verifying agent ownership...'
  );
  const ownershipError = dt(
    'featureUi.desktopAccess.ownership.error',
    'Could not verify agent ownership.'
  );
  const unownedAgent = dt(
    'featureUi.desktopAccess.ownership.unowned',
    'This agent does not belong to your account or a linked Local MindRoom installation.'
  );
  const openLimits = () => {
    if (!activeAgent) return;
    setSelectedAgent(activeAgent);
    setLimitsMode('edit');
    setError(null);
  };

  const showBlockedAgent =
    !relayTarget &&
    !limitsOpen &&
    (agents.length === 0 || (activeAgent && !ownedAgent && !pairedController));
  const title = showBlockedAgent
    ? dt('featureUi.desktopAccess.title.default', 'Mac Computer Access')
    : !activeAgent
      ? dt('featureUi.desktopAccess.title.pickAgent', 'Give an agent access to this Mac')
      : !desktopAvailable
        ? dt('featureUi.desktopAccess.title.browserPair', 'Give {{agent}} access to your Mac', {
            agent: activeAgent.displayName,
          })
        : limitsOpen
          ? pairedController
            ? dt('featureUi.desktopAccess.title.editLimits', 'Edit limits for {{agent}}', {
                agent: activeAgent.displayName,
              })
            : dt('featureUi.desktopAccess.title.chooseLimits', 'Choose limits for {{agent}}', {
                agent: activeAgent.displayName,
              })
          : pairedController || resumeControllerKey
            ? dt('featureUi.desktopAccess.title.manageAgent', '{{agent}} on this Mac', {
                agent: activeAgent.displayName,
              })
            : dt(
                'featureUi.desktopAccess.title.allowFull',
                'Allow {{agent}} full access to this Mac?',
                { agent: activeAgent.displayName }
              );

  const renderContent = () => {
    if (resumeControllerKey && !pairedController) {
      return (
        <DesktopAccessBlocked
          message={
            !loading
              ? dt(
                  'featureUi.desktopAccess.settings.resumeUnavailable',
                  'This connection is no longer ready to resume.'
                )
              : loadingLabel
          }
          loading={loading}
          onClose={handleClose}
        />
      );
    }
    if (showBlockedAgent || (!activeAgent && availableAgents.length === 0)) {
      const hasCandidates = agent !== undefined || members.length > 0;
      const loading = hasCandidates && ownership.kind === 'loading';
      const failed = hasCandidates && ownership.kind === 'error';
      const message = loading
        ? loadingLabel
        : failed
          ? ownershipError
          : agents.length === 0
            ? dt('featureUi.desktopAccess.empty.noAgents', 'No MindRoom agents found in this room.')
            : activeAgent
              ? unownedAgent
              : dt(
                  'featureUi.desktopAccess.ownership.noneOwned',
                  'None of the MindRoom agents in this room belong to your account or a linked Local MindRoom installation.'
                );
      return (
        <DesktopAccessBlocked
          message={message}
          loading={loading}
          warning={failed}
          onRetry={failed ? ownership.retry : undefined}
          onClose={handleClose}
        />
      );
    }

    if (!activeAgent) {
      return (
        <DesktopAccessAgentPicker
          agents={availableAgents}
          snapshot={snapshot}
          requesterId={requesterId}
          ownershipError={ownership.kind === 'error' ? ownershipError : undefined}
          onRetry={ownership.retry}
          onClose={handleClose}
          onChoose={(agent) => {
            setSelectedAgent(agent);
            setError(null);
            setLimitsMode(null);
            setJustPaired(false);
          }}
        />
      );
    }

    if (!desktopAvailable) {
      return (
        <BrowserPairSection
          key={activeAgent.userId}
          mx={mx}
          agent={activeAgent}
          onRelayTargetChange={(target) => {
            setRelayTarget(target);
            if (target) setSelectedAgent(target);
          }}
          onClose={handleClose}
        />
      );
    }

    if (unavailable && !pairedController) {
      return <DesktopAccessBlocked message={unavailable} warning onClose={handleClose} />;
    }

    const progressText = step ? desktopAccessProgressText(dt, step, activeAgent.displayName) : null;
    if (limitsOpen) {
      return (
        <ChooseLimitsForm
          key={activeAgent.userId}
          agentName={activeAgent.displayName}
          agentUserId={activeAgent.userId}
          snapshot={snapshot}
          controllerKey={pairedController?.controller_key}
          reviewingResume={limitsMode === 'resume'}
          needsReconnectForFull={needsReconnectForFull}
          progressText={progressText ?? (ownership.kind === 'loading' ? loadingLabel : null)}
          busy={busy}
          saveDisabled={!ownedAgent}
          error={ownership.kind === 'error' ? ownershipError : error}
          onOpenBrowserSettings={pairedController ? openBrowserSettings : undefined}
          onRetry={ownership.kind === 'error' ? ownership.retry : undefined}
          submitLabel={
            pairedController
              ? dt('featureUi.desktopAccess.limits.saveChanges', 'Save limits')
              : dt('featureUi.desktopAccess.limits.save', 'Allow with limits')
          }
          onSave={handleSaveLimits}
          onCancel={() => {
            setLimitsMode(null);
            setError(null);
          }}
        />
      );
    }

    if (pairedController && snapshot) {
      const restriction =
        unavailable ??
        (ownedAgent
          ? undefined
          : ownership.kind === 'error'
            ? ownershipError
            : ownership.kind === 'loading'
              ? loadingLabel
              : unownedAgent);
      return (
        <DesktopAccessManage
          agent={activeAgent.displayName}
          controllerKey={pairedController.controller_key}
          snapshot={snapshot}
          onSnapshot={applySnapshot}
          restriction={restriction}
          needsReconnectForFull={needsReconnectForFull}
          progressText={progressText}
          onRetry={!unavailable && ownership.kind === 'error' ? ownership.retry : undefined}
          justPaired={justPaired}
          busyAction={busyAction}
          error={error}
          onClose={handleClose}
          onEdit={openLimits}
          onUpgrade={() => {
            if (needsReconnectForFull) void runPair('full');
            else updateLimits('full');
          }}
          onDisconnect={() =>
            void runMutation(
              'disconnect',
              () =>
                disconnectAgentFromThisMac(
                  mx,
                  pairedController.controller_key,
                  activeAgent.userId,
                  pairedController.allowed_agent_names[0] ?? activeAgent.agentName
                ),
              () => setJustPaired(false)
            )
          }
        />
      );
    }

    return (
      <DesktopAccessConsent
        agent={activeAgent.displayName}
        busy={busy}
        progressText={progressText}
        error={error}
        onPair={() => void runPair('full')}
        onLimits={openLimits}
        onClose={handleClose}
      />
    );
  };

  return (
    <>
      <DesktopAccessModalHeader
        title={title}
        agentUserId={activeAgent?.userId}
        installName={ownedAgent ? ownedAgent.installName : undefined}
        onClose={handleClose}
      />
      {renderContent()}
    </>
  );
}

/** Mounts `DesktopAccessModal` inside `Modal500` whenever `desktopAccessModalAtom` is set. */
export function DesktopAccessModalDialog() {
  const request = useAtomValue(desktopAccessModalAtom);
  const setRequest = useSetAtom(desktopAccessModalAtom);
  const mx = useMatrixClient();
  const { run: runUia, prompt: uiaPrompt } = useAuthenticatedAction();
  const [limitsOpen, setLimitsOpen] = useState(false);

  const modalKey = request ? JSON.stringify([activeDesktopAccountKey(mx), request]) : '';

  useEffect(() => {
    setLimitsOpen(false);
  }, [modalKey]);

  const candidates = useMemo<Pick<DesktopAccessModalProps, 'agent' | 'members'>>(() => {
    if (!request) return {};
    const room = request.roomId ? mx.getRoom(request.roomId) : null;
    if (request.agentUserId) {
      const agentName = request.agentName ?? extractAgentName(request.agentUserId);
      const roomMember =
        room?.getMember?.(request.agentUserId) ??
        room?.getJoinedMembers?.().find((member) => member.userId === request.agentUserId);
      const userDisplayName = mx.getUser?.(request.agentUserId)?.displayName?.trim();
      const displayName =
        (roomMember ? resolveMemberDisplayName(roomMember, agentName) : undefined) ??
        (userDisplayName && userDisplayName !== request.agentUserId
          ? userDisplayName
          : undefined) ??
        agentName;
      return { agent: { userId: request.agentUserId, agentName, displayName } };
    }
    return {
      members: roomDesktopAgentCandidates(
        room?.getJoinedMembers() ?? [],
        mx.getUserId() ?? undefined
      ),
    };
  }, [mx, request]);

  if (!request) return uiaPrompt;

  const close = () => setRequest(null);

  return (
    <>
      <Modal500
        requestClose={close}
        fitContent
        narrow={!limitsOpen}
        className={classNames(css.ModalDialog, limitsOpen && css.ModalDialogLimits)}
      >
        <DesktopAccessModal
          key={modalKey}
          mx={mx}
          {...candidates}
          resumeControllerKey={request.resumeControllerKey}
          runUia={runUia}
          onClose={close}
          onLimitsOpenChange={setLimitsOpen}
        />
      </Modal500>
      {uiaPrompt}
    </>
  );
}
