import type { ReactNode } from 'react';
import { Box } from 'folds';
import { UnverifiedDeviceCard } from '../verification/UnverifiedDeviceCard';
import { KeyBackupNudge } from './KeyBackupNudge';

/** The same onboarding notices on a new account's Welcome page and in active Home. */
export function HomeOnboardingNudges({
  compact,
  localSetup,
}: {
  compact?: boolean;
  localSetup?: ReactNode;
}) {
  const notices = (
    <>
      <UnverifiedDeviceCard />
      <KeyBackupNudge />
      {localSetup}
    </>
  );
  return compact ? (
    <Box direction="Column" gap="100">
      {notices}
    </Box>
  ) : (
    notices
  );
}
