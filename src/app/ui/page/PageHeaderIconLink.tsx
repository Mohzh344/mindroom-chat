import { Icon, IconButton, Text, Tooltip, type IconSrc } from 'folds';
import { useNavigate } from 'react-router-dom';
import { TooltipProvider } from '../directional';
import { LoneTouchTarget } from '../styles/TouchTarget.css';

/** A Space header icon button with tooltip that navigates to `to`. */
export function PageHeaderIconLink({
  label,
  icon,
  to,
}: {
  label: string;
  icon: IconSrc;
  to: string;
}) {
  const navigate = useNavigate();
  return (
    <TooltipProvider
      position="Bottom"
      offset={4}
      tooltip={
        <Tooltip>
          <Text>{label}</Text>
        </Tooltip>
      }
    >
      {(triggerRef) => (
        <IconButton
          ref={triggerRef}
          className={LoneTouchTarget}
          aria-label={label}
          onClick={() => void navigate(to)}
        >
          <Icon size="400" src={icon} />
        </IconButton>
      )}
    </TooltipProvider>
  );
}
