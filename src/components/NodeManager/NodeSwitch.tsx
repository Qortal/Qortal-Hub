import { useId, useMemo } from 'react';
import {
  Box,
  Button,
  CircularProgress,
  MenuItem,
  MenuList,
  Popover,
  Typography,
  useTheme,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import CheckRoundedIcon from '@mui/icons-material/CheckRounded';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import SwapHorizRoundedIcon from '@mui/icons-material/SwapHorizRounded';
import { useTranslation } from 'react-i18next';
import { isLocalNodeUrl } from '../../constants/constants';
import type { DashboardNodeOption } from '../Group/HomeDesktop/types';
import { useDashboardNodeMenu } from '../Group/HomeDesktop/useDashboardNodeMenu';
import {
  getDashboardNodeHost,
  normalizeDashboardNodeUrl,
} from '../Group/HomeDesktop/utils';
import { ActionNote } from './NodeActionParts';
import { CardText, DetailRows, OverviewCard } from './OverviewParts';
import { quietButtonSx, windowPaperSx } from './nodeManagerLook';

const DASH = '—';

/**
 * Hub's choice of node, made as Home's "Change node" menu makes it (the same
 * hook): the saved custom nodes, the node on this PC and the public node. It
 * changes only the node Hub uses; the node left keeps running.
 */
export const useNodeSwitch = () => {
  const menu = useDashboardNodeMenu();
  const { dashboardNodeOptions, selectedNodeUrl, td } = menu;

  const options = useMemo<DashboardNodeOption[]>(() => {
    const isCurrent = (option: DashboardNodeOption) =>
      normalizeDashboardNodeUrl(option.node.url) === selectedNodeUrl;
    if (
      !isLocalNodeUrl(selectedNodeUrl) ||
      dashboardNodeOptions.some(isCurrent)
    )
      return dashboardNodeOptions;
    // Home's menu leaves out the node on this PC while it's in use: here it
    // shows, ticked, in its usual place before the public node.
    const local: DashboardNodeOption = {
      key: 'local',
      label: td('node_menu_local', 'Local Node'),
      node: { url: selectedNodeUrl, apikey: '' },
      secondary: getDashboardNodeHost(selectedNodeUrl),
      type: 'local',
    };
    return [
      ...dashboardNodeOptions.filter((option) => option.type !== 'public'),
      local,
      ...dashboardNodeOptions.filter((option) => option.type === 'public'),
    ];
  }, [dashboardNodeOptions, selectedNodeUrl, td]);

  const current =
    options.find(
      (option) => normalizeDashboardNodeUrl(option.node.url) === selectedNodeUrl
    ) ?? null;

  return { ...menu, current, options };
};

type NodeSwitch = ReturnType<typeof useNodeSwitch>;

/**
 * "Change node" and its menu, with why a switch didn't happen under it once
 * the menu is closed.
 */
export const NodeSwitchButton = ({
  nodeSwitch,
}: {
  nodeSwitch: NodeSwitch;
}) => {
  const theme = useTheme();
  const buttonId = useId();
  const menuId = useId();
  const {
    handleCloseNodeMenu,
    handleOpenNodeMenu,
    handleSelectDashboardNode,
    isSwitchingNodeUrl,
    nodeMenuAnchorEl,
    nodeSwitchError,
    options,
    selectedNodeUrl,
    td,
  } = nodeSwitch;
  const menuOpen = Boolean(nodeMenuAnchorEl);

  return (
    <Box sx={{ display: 'grid', gap: 1, justifyItems: 'start' }}>
      <Button
        aria-controls={menuOpen ? menuId : undefined}
        aria-expanded={menuOpen ? 'true' : undefined}
        aria-haspopup="menu"
        disabled={Boolean(isSwitchingNodeUrl)}
        endIcon={<ExpandMoreRoundedIcon />}
        id={buttonId}
        onClick={handleOpenNodeMenu}
        size="small"
        startIcon={
          isSwitchingNodeUrl ? (
            <CircularProgress color="inherit" size={14} />
          ) : null
        }
        sx={quietButtonSx(theme)}
        variant="outlined"
      >
        {td('change_node', 'Change node')}
      </Button>
      {nodeSwitchError && !menuOpen ? (
        <ActionNote tone="error">{nodeSwitchError}</ActionNote>
      ) : null}
      {/* A popover holding the menu, so that why a change failed can show
          under its items without sitting among them. */}
      <Popover
        anchorEl={nodeMenuAnchorEl}
        anchorOrigin={{ horizontal: 'left', vertical: 'bottom' }}
        onClose={handleCloseNodeMenu}
        open={menuOpen}
        slotProps={{
          paper: {
            sx: {
              ...windowPaperSx(theme),
              borderRadius: '10px',
              minWidth: 260,
              mt: 0.7,
              p: 0.6,
            },
          },
        }}
        transformOrigin={{ horizontal: 'left', vertical: 'top' }}
      >
        <MenuList
          aria-labelledby={buttonId}
          autoFocusItem={menuOpen}
          id={menuId}
          // As a menu does: Tab leaves it, closed.
          onKeyDown={(event) => {
            if (event.key !== 'Tab') return;
            event.preventDefault();
            handleCloseNodeMenu();
          }}
          sx={{ p: 0 }}
        >
          {options.map((option) => {
            const url = normalizeDashboardNodeUrl(option.node.url);
            const isCurrent = url === selectedNodeUrl;
            return (
              <MenuItem
                aria-checked={isCurrent}
                disabled={Boolean(isSwitchingNodeUrl)}
                key={option.key}
                onClick={() => void handleSelectDashboardNode(option)}
                role="menuitemradio"
                sx={{
                  alignItems: 'center',
                  borderRadius: '8px',
                  color: isCurrent
                    ? theme.palette.text.primary
                    : theme.palette.text.secondary,
                  display: 'flex',
                  gap: 1.5,
                  px: 1.15,
                  py: 0.8,
                  ...(option.type === 'public' && options.length > 1
                    ? {
                        borderTop: `1px solid ${alpha(theme.palette.divider, 0.32)}`,
                        mt: 0.55,
                      }
                    : {}),
                }}
              >
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Typography
                    sx={{
                      fontSize: '0.86rem',
                      fontWeight: 700,
                      lineHeight: 1.25,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {option.label}
                  </Typography>
                  {option.secondary !== option.label ? (
                    <Typography
                      sx={{
                        color: alpha(theme.palette.text.secondary, 0.78),
                        fontSize: '0.74rem',
                        lineHeight: 1.3,
                        mt: 0.3,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {option.secondary}
                    </Typography>
                  ) : null}
                </Box>
                {isSwitchingNodeUrl === url ? (
                  <CircularProgress size={16} thickness={5} />
                ) : isCurrent ? (
                  <CheckRoundedIcon aria-hidden sx={{ fontSize: 18 }} />
                ) : null}
              </MenuItem>
            );
          })}
        </MenuList>
        {nodeSwitchError ? (
          <Typography
            role="alert"
            sx={{
              color: theme.palette.error.main,
              fontSize: '0.78rem',
              lineHeight: 1.35,
              px: 1.15,
              py: 0.8,
            }}
          >
            {nodeSwitchError}
          </Typography>
        ) : null}
      </Popover>
    </Box>
  );
};

/** Node control's card: the node Hub uses, and "Change node". */
export const NodeInUseCard = () => {
  const { t } = useTranslation(['node']);
  const capitalize = { postProcess: 'capitalizeFirstChar' } as const;
  const nodeSwitch = useNodeSwitch();
  const { current } = nodeSwitch;
  return (
    <OverviewCard
      icon={<SwapHorizRoundedIcon />}
      id="control_switch"
      title={t('node:manager.switch.title', capitalize)}
    >
      <CardText>{t('node:manager.switch.body')}</CardText>
      <DetailRows
        rows={[
          [t('node:manager.node.kind', capitalize), current?.label ?? DASH],
          [
            t('node:manager.node.address', capitalize),
            current?.secondary ?? DASH,
          ],
        ]}
      />
      <NodeSwitchButton nodeSwitch={nodeSwitch} />
    </OverviewCard>
  );
};

/** "Change node" on its own, for the public node's card. */
export const NodeSwitchOnly = () => {
  const nodeSwitch = useNodeSwitch();
  return <NodeSwitchButton nodeSwitch={nodeSwitch} />;
};
