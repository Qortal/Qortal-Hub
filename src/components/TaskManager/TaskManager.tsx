import {
  ClickAwayListener,
  IconButton,
  Paper,
  Popper,
  Tooltip,
  useTheme,
  type TooltipProps,
} from '@mui/material';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutline';
import PendingIcon from '@mui/icons-material/Pending';
import TaskAltIcon from '@mui/icons-material/TaskAlt';
import { alpha, keyframes } from '@mui/material/styles';
import { getBaseApiReact } from '../../App';
import { executeEvent } from '../../utils/events';
import { useAtom, useSetAtom } from 'jotai';
import { memberGroupsAtom, txListAtom, userInfoAtom } from '../../atoms/global';
import { useTranslation } from 'react-i18next';
import { TIME_MINUTES_1_IN_MILLISECONDS } from '../../constants/constants';
import {
  applyReticulumJoinUnreadBaseline,
  resolveReticulumMembershipJoinedAt,
} from '../Chat/reticulumJoinUnreadBaseline';
import { windowPaperSx } from '../NodeManager/nodeManagerLook';
import { TransactionsPanel } from './TransactionsPanel';
import {
  barStateOf,
  readTransaction,
  sectionsOf,
  SENT_KIND,
  settledKeys,
  signatureOf,
  type BarState,
} from './txWindowData';
import { taskWindowOpenAtom, taskWindowSeenAtom } from './taskWindowState';
import { useTxChainStatus } from './useTxChainStatus';

/** How often a sent transaction is checked for its block. */
export const SENT_CHECK_INTERVAL_MS = 20_000;
/** A sent transaction the node no longer knows after this long was dropped. */
export const SENT_DROPPED_AFTER_MS = 10 * 60_000;

/** On its way: the icon breathes, slowly. */
const pendingPulse = keyframes`
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
`;
/** Done: the icon settles in once. */
const settle = keyframes`
  from { opacity: 0.4; transform: scale(0.8); }
  to { opacity: 1; transform: scale(1); }
`;

export const TaskManager = ({
  getUserInfo,
  buttonSx = undefined,
  iconSx = undefined,
  tooltipSlotProps,
  tooltipTitle,
}: {
  getUserInfo: (useTimer?: boolean) => Promise<void>;
  buttonSx?: any;
  iconSx?: any;
  tooltipSlotProps?: TooltipProps['slotProps'];
  /** The tooltip for the button's words, which say its state. */
  tooltipTitle?: (label: string) => ReactNode;
}) => {
  const [memberGroups, setMemberGroups] = useAtom(memberGroupsAtom);
  const [txList, setTxList] = useAtom(txListAtom);
  const [userInfo] = useAtom(userInfoAtom);
  // The window: beside Hub, not over it. Only the button opens it; a new
  // task never does. A click anywhere else in Hub closes it.
  const [windowOpen, setWindowOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  // The keyboard goes into the window as it opens, so Escape closes it.
  const windowRef = useCallback((paper: HTMLDivElement | null) => {
    paper?.focus({ preventScroll: true });
  }, []);
  const intervals = useRef<Record<string, ReturnType<typeof setInterval>>>({});
  const membershipIntervals = useRef<
    Record<string, ReturnType<typeof setInterval>>
  >({});
  const theme = useTheme();
  const { t } = useTranslation(['auth', 'core', 'group', 'question']);

  const popoverOpen = windowOpen;
  // The nav bar keeps this button while the window is open, also when
  // signed out.
  const setTaskWindowOpen = useSetAtom(taskWindowOpenAtom);
  useEffect(() => {
    setTaskWindowOpen(popoverOpen);
  }, [popoverOpen, setTaskWindowOpen]);
  useEffect(() => () => setTaskWindowOpen(false), [setTaskWindowOpen]);
  // Another account (or signed out) closes the window.
  const account = userInfo?.address ?? null;
  const windowAccount = useRef(account);
  useEffect(() => {
    if (windowAccount.current === account) return;
    windowAccount.current = account;
    setWindowOpen(false);
  }, [account]);
  // Where each transaction stands, read only while the window is open.
  // Closed, what was read in a block stays and Hub's own checks of each
  // task stand for the rest.
  const chain = useTxChainStatus(
    (txList || []).map(signatureOf).filter(Boolean),
    popoverOpen
  );
  // The window's sections, which the button shows too: orange while a task
  // is on its way, green once the last is done, the error colour for a send
  // the node dropped; neutral again once the window has shown them.
  const sections = sectionsOf(txList || [], chain.reads, chain.height);
  const [seen, setSeen] = useAtom(taskWindowSeenAtom);
  const barState = barStateOf(sections, seen);
  // A task Hub has just called done is read again at once, so the window
  // shows it reaching Done without waiting for the next round.
  const doneFlags = (txList || []).map((tx) => (tx?.done ? 1 : 0)).join('');
  const { refresh: refreshChain } = chain;
  useEffect(() => {
    refreshChain();
  }, [doneFlags, refreshChain]);

  // Opening or closing the window shows what is done or dropped.
  const showWindow = (open: boolean) => {
    setSeen(settledKeys(sections));
    setWindowOpen(open);
  };

  const handleIconClick = () => {
    showWindow(!popoverOpen);
  };

  // Closed from inside the window (Escape, its close button), the keyboard
  // goes back to the button.
  const handleClosePopover = () => {
    showWindow(false);
    buttonRef.current?.focus();
  };
  // Closed by a click elsewhere, the keyboard stays where the click put it.
  const handleClickAway = () => {
    showWindow(false);
  };
  const clickAwayRef = useRef(handleClickAway);
  clickAwayRef.current = handleClickAway;

  // A click in a Q-App (its webview, or an iframe) reaches Hub only as
  // Hub's page losing focus to it.
  useEffect(() => {
    if (!popoverOpen) return;
    let timer: number | undefined;
    const onBlur = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const focused = document.activeElement;
        if (
          focused instanceof HTMLIFrameElement ||
          focused?.tagName === 'WEBVIEW'
        )
          clickAwayRef.current();
      }, 0);
    };
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('blur', onBlur);
      window.clearTimeout(timer);
    };
  }, [popoverOpen]);

  /**
   * A sent transaction (useSentTransactions) is done once it is in a block,
   * or when the node no longer knows it long after it was sent: dropped, so
   * it never happened.
   */
  const watchUntilInBlock = (record: Record<string, any>) => {
    const signature = record.signature;
    // When it was sent, as the node's answer says; without one, from now, so
    // a read that doesn't find it yet isn't taken for a drop.
    const sentAt = Number(record.timestamp) || Date.now();
    let busy = false;
    const check = async () => {
      if (busy) return;
      busy = true;
      try {
        const read = await readTransaction(getBaseApiReact(), signature);
        const dropped =
          read.state === 'unknown' &&
          Date.now() - sentAt > SENT_DROPPED_AFTER_MS;
        if ((read.state === 'found' && read.tx.blockHeight) || dropped) {
          clearInterval(intervals.current[signature]);
          delete intervals.current[signature];
          setTxList((current) =>
            current.map((candidate) =>
              candidate?.type === SENT_KIND &&
              candidate?.signature === signature
                ? dropped
                  ? { ...candidate, done: true, dropped: true }
                  : { ...candidate, done: true }
                : candidate
            )
          );
        }
      } finally {
        busy = false;
      }
    };
    intervals.current[signature] = setInterval(
      () => void check(),
      SENT_CHECK_INTERVAL_MS
    );
  };

  const getStatus = (
    { signature }: { signature: string },
    callback?: (ok: boolean) => void
  ) => {
    let stop = false;
    const getAnswer = async () => {
      const getTx = async () => {
        const url = `${getBaseApiReact()}/transactions/signature/${signature}`;
        const res = await fetch(url);
        return await res.json();
      };

      if (!stop) {
        stop = true;
        try {
          const txTransaction = await getTx();
          if (!txTransaction.error && txTransaction.signature) {
            await new Promise((res) =>
              setTimeout(() => {
                res(null);
              }, TIME_MINUTES_1_IN_MILLISECONDS)
            );
            setTxList((prev) => {
              const previousData = [...prev];
              const findTxWithSignature = previousData.findIndex(
                (tx) => tx.signature === signature
              );
              if (findTxWithSignature !== -1) {
                previousData[findTxWithSignature].done = true;
                return previousData;
              }
              return previousData;
            });
            if (callback) {
              callback(true);
            }
            clearInterval(intervals.current[signature]);
          }
        } catch (error) {
          console.log(error);
        }
        stop = false;
      }
    };

    intervals.current[signature] = setInterval(
      getAnswer,
      TIME_MINUTES_1_IN_MILLISECONDS
    );
  };

  useEffect(() => {
    setTxList((prev) => {
      const previousData = [...prev];
      // Looked up in the list being changed: a send added since the render
      // would shift the render's positions.
      memberGroups.forEach((group) => {
        const findGroup = previousData.findIndex(
          (tx) => tx?.type === 'joined-group' && tx?.groupId === group.groupId
        );
        if (findGroup !== -1 && !previousData[findGroup]?.done) {
          previousData[findGroup].done = true;
        }
      });

      memberGroups.forEach((group) => {
        const findGroup = previousData.findIndex(
          (tx) =>
            tx?.type === 'created-group' && tx?.groupName === group.groupName
        );
        if (findGroup !== -1 && !previousData[findGroup]?.done) {
          previousData[findGroup].done = true;
        }
      });

      prev.forEach((tx, index) => {
        if (
          tx?.type === 'leave-group' &&
          memberGroups.findIndex((group) => tx?.groupId === group.groupId) ===
            -1
        ) {
          previousData[index].done = true;
        }
      });

      return previousData;
    });
  }, [memberGroups, getUserInfo]);

  useEffect(() => {
    const pendingJoins = txList.filter(
      (tx) =>
        tx?.type === 'joined-group' &&
        tx?.done !== true &&
        Number.isInteger(Number(tx?.groupId)) &&
        Number(tx.groupId) > 0
    );
    for (const tx of pendingJoins) {
      const groupId = Number(tx.groupId);
      const address = String(
        tx?.memberAddress || tx?.creatorAddress || userInfo?.address || ''
      ).trim();
      if (!address) continue;
      const intervalKey = `${tx?.signature || groupId}:${address}`;
      if (membershipIntervals.current[intervalKey]) continue;
      let requestInFlight = false;
      const reconcileMembership = async () => {
        if (requestInFlight) return;
        requestInFlight = true;
        try {
          const response = await fetch(
            `${getBaseApiReact()}/groups/member/${encodeURIComponent(address)}`
          );
          if (!response.ok) return;
          const value = await response.json();
          const groups = Array.isArray(value)
            ? value
            : Array.isArray(value?.groups)
              ? value.groups
              : [];
          const confirmedGroup = groups.find(
            (group: any) => Number(group?.groupId) === groupId
          );
          if (!confirmedGroup) return;
          const joinedAt = await resolveReticulumMembershipJoinedAt(
            groupId,
            address
          ).catch(() => null);
          const confirmedMembership = joinedAt
            ? { ...confirmedGroup, reticulumJoinedAt: joinedAt }
            : confirmedGroup;

          setMemberGroups((current: any[]) => {
            const existingIndex = current.findIndex(
              (group: any) => Number(group?.groupId) === groupId
            );
            if (existingIndex === -1) return [confirmedMembership, ...current];
            const next = [...current];
            next[existingIndex] = {
              ...next[existingIndex],
              ...confirmedMembership,
            };
            return next;
          });
          setTxList((current) =>
            current.map((candidate) =>
              candidate === tx ||
              (candidate?.type === 'joined-group' &&
                Number(candidate?.groupId) === groupId &&
                candidate?.done !== true)
                ? { ...candidate, done: true }
                : candidate
            )
          );
          window.clearInterval(membershipIntervals.current[intervalKey]);
          delete membershipIntervals.current[intervalKey];

          if (joinedAt) {
            for (const delay of [0, 1_500, 4_000, 10_000]) {
              window.setTimeout(() => {
                void applyReticulumJoinUnreadBaseline({
                  address,
                  groupId,
                  joinedAt,
                });
              }, delay);
            }
          }
        } catch {
          // The transaction or node membership index may still be pending.
        } finally {
          requestInFlight = false;
        }
      };
      membershipIntervals.current[intervalKey] = window.setInterval(
        () => void reconcileMembership(),
        3_000
      );
      void reconcileMembership();
    }
  }, [setMemberGroups, setTxList, txList, userInfo?.address]);

  useEffect(
    () => () => {
      for (const timer of Object.values(intervals.current)) {
        clearInterval(timer);
      }
      for (const timer of Object.values(membershipIntervals.current)) {
        clearInterval(timer);
      }
    },
    []
  );

  const checkForName = useCallback(async (address) => {
    if (!address) return;
    const startTime = Date.now();
    const TIMEOUT = 5 * 60 * 1000; // 5 minutes
    const INTERVAL = 5000; // every 5 seconds

    async function fetchName() {
      try {
        const response = await fetch(
          `${getBaseApiReact()}/names/primary/${address}`
        );
        const nameData = await response.json();

        if (nameData?.name) {
          getUserInfo();
          return true;
        }
      } catch (err) {
        console.error('Error checking name:', err);
      }
      return false;
    }

    const checkLoop = async () => {
      const found = await fetchName();
      if (found) return; // stop polling

      if (Date.now() - startTime < TIMEOUT) {
        setTimeout(checkLoop, INTERVAL);
      }
    };

    checkLoop();
  }, []);

  useEffect(() => {
    txList.forEach((tx) => {
      if (
        [
          'created-common-secret',
          'joined-group-request',
          'join-request-accept',
          // Nothing else ever marks a group update done.
          'updated-group',
        ].includes(tx?.type) &&
        tx?.signature &&
        !tx.done
      ) {
        if (!intervals.current[tx.signature]) {
          getStatus({ signature: tx.signature });
        }
      }
      if (tx?.type === SENT_KIND && signatureOf(tx) && !tx.done) {
        if (!intervals.current[tx.signature]) watchUntilInBlock(tx);
      }
      if (tx?.type === 'register-name' && tx?.signature && !tx.done) {
        if (!intervals.current[tx.signature]) {
          getStatus({ signature: tx.signature }, () =>
            checkForName(tx?.creatorAddress)
          );
        }
      }
      if (
        (tx?.type === 'remove-rewardShare' || tx?.type === 'add-rewardShare') &&
        tx?.signature &&
        !tx.done
      ) {
        if (!intervals.current[tx.signature]) {
          const sendEventForRewardShare = () => {
            executeEvent('refresh-rewardshare-list', {});
          };
          getStatus({ signature: tx.signature }, sendEventForRewardShare);
        }
      }
    });
  }, [txList]);

  const barLabel = t(
    barState === 'idle'
      ? 'core:message.generic.ongoing_transactions'
      : barState === 'failed'
        ? 'core:tx_window.section.dropped'
        : `core:tx_window.bar.${barState}`,
    { postProcess: 'capitalizeFirstChar' }
  );
  const barColor: Record<BarState, string | undefined> = {
    idle: undefined,
    pending: theme.palette.warning.main,
    confirmed: theme.palette.success.main,
    failed: theme.palette.error.main,
  };
  const stateColor = barColor[barState];
  const BarIcon =
    barState === 'pending'
      ? PendingIcon
      : barState === 'failed'
        ? ErrorOutlineIcon
        : TaskAltIcon;
  // No motion when the system or Hub's "Reduce UI Animations" asks.
  const stillSx = {
    '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
    'html[data-hub-ui-animations="off"] &': { animation: 'none' },
  };

  const triggerButton = (
    <IconButton
      disableFocusRipple
      disableRipple
      aria-label={barLabel}
      aria-expanded={popoverOpen ? 'true' : 'false'}
      aria-haspopup="dialog"
      data-state={barState}
      ref={buttonRef}
      tabIndex={-1}
      onClick={handleIconClick}
      size="small"
      sx={{
        color: theme.palette.text.secondary,
        '&.MuiIconButton-root': {
          width: 26,
          height: 26,
        },
        ...(buttonSx || {}),
        // The state's colour fades in on the button's edge and ground.
        ...(stateColor
          ? {
              backgroundColor: alpha(
                stateColor,
                theme.palette.mode === 'dark' ? 0.14 : 0.1
              ),
              borderColor: alpha(stateColor, 0.5),
            }
          : {}),
        transition:
          'background-color 450ms ease, border-color 450ms ease, color 140ms ease, transform 120ms ease, box-shadow 140ms ease',
      }}
    >
      <BarIcon
        key={barState}
        sx={{
          ...(iconSx || {}),
          ...(stateColor ? { color: stateColor } : {}),
          animation:
            barState === 'pending'
              ? `${pendingPulse} 1.8s ease-in-out infinite`
              : barState === 'confirmed'
                ? `${settle} 420ms ease-out`
                : 'none',
          ...stillSx,
        }}
      />
    </IconButton>
  );

  return (
    <>
      {tooltipTitle != null ? (
        <Tooltip
          arrow
          disableInteractive
          placement="bottom"
          slotProps={tooltipSlotProps}
          title={tooltipTitle(barLabel)}
        >
          {triggerButton}
        </Tooltip>
      ) : (
        triggerButton
      )}

      <Popper
        anchorEl={buttonRef.current}
        modifiers={[{ name: 'offset', options: { offset: [0, 6] } }]}
        open={popoverOpen && Boolean(buttonRef.current)}
        placement="bottom-end"
        // A box for the dialog inside it, not a tooltip (Popper's default).
        role="presentation"
        // Under Hub's dialogs and its lock screen, over the page.
        sx={{ zIndex: theme.zIndex.modal - 1 }}
      >
        {/* A press anywhere else in Hub closes it; its button toggles it. */}
        <ClickAwayListener
          mouseEvent="onPointerDown"
          touchEvent={false}
          onClickAway={(event) => {
            if (buttonRef.current?.contains(event.target as Node)) return;
            handleClickAway();
          }}
        >
          <Paper
            aria-label={t('core:message.generic.ongoing_transactions', {
              postProcess: 'capitalizeFirstChar',
            })}
            elevation={0}
            ref={windowRef}
            role="dialog"
            tabIndex={-1}
            sx={{
              ...windowPaperSx(theme),
              display: 'flex',
              flexDirection: 'column',
              maxHeight: 'min(560px, 75vh)',
              maxWidth: 'calc(100vw - 16px)',
              outline: 'none',
              overflow: 'hidden',
              width: 'min(400px, calc(100vw - 16px))',
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return;
              // Only this window: Hub's own Escape (leaving Home's editing)
              // doesn't hear it.
              event.stopPropagation();
              handleClosePopover();
            }}
          >
            <TransactionsPanel
              height={chain.height}
              reads={chain.reads}
              txList={txList}
              onClose={handleClosePopover}
              onRetry={chain.refresh}
            />
          </Paper>
        </ClickAwayListener>
      </Popper>
    </>
  );
};
