import type { ComponentProps } from 'react';
import { Box, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { DialogCloseButton } from '../../ui/DialogChrome';
import { SheetTitleBar } from '../../ui/DialogChrome.css';
import { Header } from '../../ui/glass/GlassPrimitives';

export function StaleDialogHeader(
  close: Pick<ComponentProps<typeof DialogCloseButton>, 'onClick' | 'ref' | 'disabled'>
) {
  const { t } = useTranslation();
  return (
    <Header size="500" className={SheetTitleBar}>
      <Box grow="Yes" alignItems="Center">
        <Text as="h2" size="H4" data-dialog-title>
          {t('staleThreads.title')}
        </Text>
      </Box>
      <DialogCloseButton {...close} label={t('accountSwitcher.close')} />
    </Header>
  );
}
