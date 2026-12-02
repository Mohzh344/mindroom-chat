import { Box, Text } from 'folds';
import { DialogCloseButton } from '../ui/DialogChrome';
import { useDesktopT } from './desktopAccessHelpers';
import * as css from './desktopAccess.css';

export function DesktopAccessModalHeader({
  title,
  agentUserId,
  deviceId,
  installName,
  onClose,
}: {
  title: string;
  agentUserId?: string;
  deviceId?: string;
  installName?: string;
  onClose: () => void;
}) {
  const dt = useDesktopT();
  return (
    <div className={css.ModalHeader}>
      <Box direction="Column" gap="100" style={{ minWidth: 0 }}>
        <Text as="h2" size="H4" data-dialog-title="">
          {title}
        </Text>
        {agentUserId && (
          <Text
            size="T200"
            priority="300"
            className={css.MonospaceText}
            dir="ltr"
            data-testid="desktop-access-agent-id"
          >
            {agentUserId}
          </Text>
        )}
        {deviceId && (
          <Text size="T200" priority="300" className={css.MonospaceText}>
            {dt('featureUi.desktopAccess.incoming.controllerDevice', 'Device: {{device}}', {
              device: deviceId,
            })}
          </Text>
        )}
        {installName && (
          <Text size="T200" priority="300">
            {dt('featureUi.desktopAccess.ownership.installation', 'Local MindRoom: {{name}}', {
              name: installName,
            })}
          </Text>
        )}
      </Box>
      <DialogCloseButton
        label={dt('featureUi.desktopAccess.actions.close', 'Close')}
        iconSize="100"
        onClick={onClose}
      />
    </div>
  );
}
