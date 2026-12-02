import {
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
import { getBaseApiReact } from '../../App';
import { executeEvent } from '../../utils/events';
import { useAtom, useSetAtom, useStore } from 'jotai';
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
  newTasksSince,
  readTransaction,
  sectionsOf,
  SENT_KIND,
  signatureOf,
} from './txWindowData';
import { taskWindowOpenAtom, taskWindowSeenAtom } from './taskWindowState';
import { statusColor } from './txWindowLook';
import { useTxChainStatus } from './useTxChainStatus';

/** How often a sent transaction is checked for its block. */
export const SENT_CHECK_INTERVAL_MS = 20_000;
/** A sent transaction the node no longer knows after this long was dropped. */
export const SENT_DROPPED_AFTER_MS = 10 * 60_000;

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
  tooltipTitle?: ReactNode;
}) => {
  const [memberGroups, setMemberGroups] = useAtom(memberGroupsAtom);
  const [txList, setTxList] = useAtom(txListAtom);
  const [userInfo] = useAtom(userInfoAtom);
  // The window: beside Hub, not over it. It opens by itself for a new task
  // on its way and stays until the user closes it.
  const [windowOpen, setWindowOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  // Opened with its button, the keyboard goes into the window, so Escape
  // closes it; opened by itself, the keyboard stays where the user is.
  const focusOnOpenRef = useRef(false);
  const windowRef = useCallback((paper: HTMLDivElement | null) => {
    if (!paper || !focusOnOpenRef.current) return;
    focusOnOpenRef.current = false;
    paper.focus({ preventScroll: true });
  }, []);
  const store = useStore();
  const intervals = useRef<Record<string, ReturnType<typeof setInterval>>>({});
  const membershipIntervals = useRef<
    Record<string, ReturnType<typeof setInterval>>
  >({});
  const theme = useTheme();
  const { t } = useTranslation(['auth', 'core', 'group', 'question']);

  const popoverOpen = windowOpen;
  // The nav bar keeps this button while the window is open, so the last
  // transaction can be seen reaching Done.
  const setTaskWindowOpen = useSetAtom(taskWindowOpenAtom);
  useEffect(() => {
    setTaskWindowOpen(popoverOpen);
  }, [popoverOpen, setTaskWindowOpen]);
  useEffect(() => () => setTaskWindowOpen(false), [setTaskWindowOpen]);
  // An emptied list (another account, signed out) closes the window.
  const hasTasks = (txList?.length ?? 0) > 0;
  useEffect(() => {
    if (!hasTasks) setWindowOpen(false);
  }, [hasTasks]);
  // A new task on its way opens the window; one it has seen doesn't, so a
  // window the user closed stays closed until the next.
  const account = userInfo?.address ?? null;
  useEffect(() => {
    const { hasNew, next } = newTasksSince(
      store.get(taskWindowSeenAtom),
      account,
      txList || []
    );
    store.set(taskWindowSeenAtom, next);
    if (hasNew) setWindowOpen(true);
  }, [account, store, txList]);
  // Where each transaction stands, read only while the window is open.
  const chain = useTxChainStatus(
    (txList || []).map(signatureOf).filter(Boolean),
    popoverOpen
  );
  // A task Hub has just called done is read again at once, so the window
  // shows it reaching Done without waiting for the next round.
  const doneFlags = (txList || []).map((tx) => (tx?.done ? 1 : 0)).join('');
  const { refresh: refreshChain } = chain;
  useEffect(() => {
    refreshChain();
  }, [doneFlags, refreshChain]);

  const handleIconClick = () => {
    focusOnOpenRef.current = !popoverOpen;
    setWindowOpen((open) => !open);
  };

  const handleClosePopover = () => {
    setWindowOpen(false);
  };

  /**
   * A sent transaction (useSentTransactions) is done once it is in a block,
   * or when the node no longer knows it long after it was sent: dropped, so
   * it never happened. A drop opens the window, so it doesn't pass unseen.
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
          if (dropped) {
            // Open before the list says it is done, so the bar keeps the
            // button and its window even when this was the last task.
            setTaskWindowOpen(true);
            setWindowOpen(true);
          }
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

  // Nothing on its way: no button, unless its window is open.
  if (!hasTasks || (!popoverOpen && txList.every((item) => item?.done)))
    return null;
  // The button says what the window's header says: a transaction in a block
  // counts as done even before Hub's own check says so, and one waiting for
  // a block as on its way. A dropped send is never shown as done.
  const sections = sectionsOf(txList, chain.reads, chain.height);
  const onItsWay = sections.pending.length > 0;
  const anyDropped = sections.dropped.length > 0;

  const triggerButton = (
    <IconButton
      disableFocusRipple
      disableRipple
      aria-label={t('core:message.generic.ongoing_transactions', {
        postProcess: 'capitalizeFirstChar',
      })}
      aria-expanded={popoverOpen ? 'true' : 'false'}
      aria-haspopup="dialog"
      ref={buttonRef}
      tabIndex={-1}
      onClick={handleIconClick}
      size="small"
      sx={{
        color: onItsWay
          ? theme.palette.primary.light
          : anyDropped
            ? statusColor(theme, { kind: 'dropped' })
            : theme.palette.text.secondary,
        '&.MuiIconButton-root': {
          width: 26,
          height: 26,
        },
        ...(buttonSx || {}),
      }}
    >
      {onItsWay ? (
        <PendingIcon sx={iconSx || undefined} />
      ) : anyDropped ? (
        <ErrorOutlineIcon sx={iconSx || undefined} />
      ) : (
        <TaskAltIcon sx={iconSx || undefined} />
      )}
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
          title={tooltipTitle}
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
            buttonRef.current?.focus();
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
      </Popper>
    </>
  );
};
