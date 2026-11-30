import { useCallback, useEffect, useRef, useState } from 'react';
import { useAtom } from 'jotai';
import { Modal500 } from '../ui/Modal500';
import {
  getRecoverableSettingsPage,
  settingsModalAtom,
  type LastSettingsPage,
} from '../navigation/settingsModal';
import type { SettingsPageId } from '../preferences/settingsRegistry';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { SettingsDialog } from '../ui/settings/frame.css';
import { Settings } from './Settings';

export function SettingsModalRenderer() {
  const [state, setState] = useAtom(settingsModalAtom);
  // Wider screens get the larger dialog; a phone keeps the dialog's margin.
  const phone = useScreenSizeContext() === ScreenSize.Mobile;

  const isOpen = state !== undefined;
  const activePageRef = useRef<SettingsPageId | undefined>(undefined);
  const wasOpenRef = useRef(false);
  const [lastClosed, setLastClosed] = useState<LastSettingsPage | undefined>(undefined);
  const handleActivePageChange = useCallback((page: SettingsPageId | undefined) => {
    activePageRef.current = page;
  }, []);

  useEffect(() => {
    if (wasOpenRef.current && !isOpen) {
      const page = activePageRef.current;
      setLastClosed(page ? { page, closedAt: Date.now() } : undefined);
      activePageRef.current = undefined;
    } else if (!wasOpenRef.current && isOpen) {
      setLastClosed(undefined);
    }
    wasOpenRef.current = isOpen;
  }, [isOpen]);

  if (!state) return null;

  const recoveredPage =
    state.initialPage === undefined ? getRecoverableSettingsPage(lastClosed) : undefined;
  const closeSettings = () => setState(undefined);

  return (
    <Modal500 requestClose={closeSettings} className={phone ? undefined : SettingsDialog}>
      <div data-settings-modal="" style={{ display: 'contents' }}>
        <Settings
          key={state.requestId}
          initialPage={state.initialPage}
          initialSetting={state.initialSetting}
          recoveredPage={recoveredPage}
          onActivePageChange={handleActivePageChange}
          requestClose={closeSettings}
        />
      </div>
    </Modal500>
  );
}
