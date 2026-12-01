import { useTranslation } from 'react-i18next';
import { useStore } from 'jotai';
import { createSpaceModalAtom } from '../../navigation/createSpaceModal';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { waitForJoinedRoom } from '../../matrix/waitForJoinedRoom';
import {
  useCloseCreateSpaceModal,
  useCreateSpaceModalState,
} from '../../navigation/useCreateSpaceModal';
import { CreateDialogFrame } from '../../ui/CreateDialogFrame';
import { CreateRoomForm } from '../../rooms/create/CreateRoom';

/**
 * The "Create Space" dialog. Home and subspace creation stay in place; otherwise the new
 * top-level space opens once sync has it.
 */
export function CreateSpaceModalRenderer() {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const store = useStore();
  const requested = useCreateSpaceModalState();
  const close = useCloseCreateSpaceModal();
  const { navigateSpace } = useRoomNavigate();
  if (!requested) return null;

  const parent = requested.spaceId ? (client.getRoom(requested.spaceId) ?? undefined) : undefined;
  const title = parent
    ? t('featureUi.createSpace.createSpaceModal.newSpace')
    : t('nav.createSpace');

  const handleCreated = (spaceId: string) => {
    // An in-flight request may finish after its dialog was dismissed.
    if (store.get(createSpaceModalAtom) !== requested) return;
    close();
    requested.onCreated?.(spaceId);
    if (parent || requested.navigateOnCreate === false) return;
    waitForJoinedRoom(client, spaceId).then(
      () => navigateSpace(spaceId),
      () => navigateSpace(spaceId)
    );
  };

  return (
    <CreateDialogFrame title={title} requestClose={close}>
      <CreateRoomForm
        key={requested.spaceId ?? ''}
        kind="space"
        space={parent}
        onCreate={handleCreated}
      />
    </CreateDialogFrame>
  );
}
