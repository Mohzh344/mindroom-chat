import classNames from 'classnames';
import { Box, as } from 'folds';
import { useGlassHighlight } from '../../ui/glass/liquid/useLiquidGlass';
import * as css from './UrlPreview.css';

export const external = { target: '_blank', rel: 'noreferrer noopener' } as const;

/** The pointer highlight follows the cursor like other inline cards. */
export const UrlPreview = as<'div', { rich?: boolean }>(({ className, rich, ...props }, ref) => {
  const highlight = useGlassHighlight<HTMLDivElement>(ref);
  return (
    <Box
      shrink="No"
      {...props}
      className={classNames(css.Card, rich && css.Rich, className)}
      ref={highlight}
    />
  );
});
