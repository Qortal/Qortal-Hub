import { useEffect, useRef, useState } from 'react';
import {
  Box,
  IconButton,
  Paper,
  Typography,
  alpha,
  useTheme,
} from '@mui/material';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import KeyRoundedIcon from '@mui/icons-material/KeyRounded';
import { useTranslation } from 'react-i18next';
import { useAtom, useAtomValue } from 'jotai';
import { getBaseApiReact } from '../../App';
import {
  groupKeyAdminRemovalsAtom,
  groupKeyPromptHoldsAtom,
} from '../../atoms/groupE2eKeys';
import type { GroupKeyStates } from './groupE2eKeyLoader';
import {
  groupKeyPromptFor,
  type GroupKeyPrompt as GroupKeyPromptValue,
  type GroupKeyPromptCore,
  type GroupKeyPromptReason,
} from './groupKeyPrompt';
import { GroupKeyPublishButton } from './GroupKeyPublishButton';
import { NotifyAdminsButton } from './NotifyAdminsButton';
import { useMemberGroupName } from '../Chat/groupE2eUi';
import type { GroupKeyScope } from './groupKeyUnion';
import {
  groupKeyWaitingFor,
  parseGroupMemberRows,
  type GroupMemberRow,
} from './groupKeyWaiting';
import { GroupKeyWaitingMembers } from './GroupKeyWaitingMembers';

/** How often Core's member and admin lists are read while the prompt shows. */
export const GROUP_KEY_PROMPT_REFRESH_MS = 3 * 60_000;

const REASON_KEYS: Record<
  GroupKeyPromptReason,
  Record<GroupKeyScope, string>
> = {
  members_waiting: {
    g: 'group:key_prompt.members_waiting',
    a: 'group:key_prompt.members_waiting',
  },
  someone_left: {
    g: 'group:key_prompt.someone_left',
    a: 'group:key_prompt.someone_left',
  },
  admins_waiting: {
    g: 'group:key_prompt.admins_waiting',
    a: 'group:key_prompt.admins_waiting',
  },
  admin_removed: {
    g: 'group:key_prompt.admin_removed_group',
    a: 'group:key_prompt.admin_removed_admin',
  },
  newest_key_not_current: {
    g: 'group:key_prompt.newest_key_not_current_group',
    a: 'group:key_prompt.newest_key_not_current_admin',
  },
  // Asked for the group key only.
  no_key_yet: {
    g: 'group:key_prompt.no_key_yet',
    a: 'group:key_prompt.no_key_yet',
  },
};

/** Core's members and admins of the group, or null when it didn't answer. */
/** Core's lists, and its member rows (with join times) for who waits. */
type PromptLists = GroupKeyPromptCore & { rows: GroupMemberRow[] };

const readGroupLists = async (groupId: number): Promise<PromptLists | null> => {
  const read = async (onlyAdmins: boolean) => {
    const response = await fetch(
      `${getBaseApiReact()}/groups/members/${groupId}?limit=0${onlyAdmins ? '&onlyAdmins=true' : ''}`
    );
    if (!response?.ok) return null;
    const data = await response.json();
    return Array.isArray(data?.members) ? data : null;
  };
  try {
    const [membersRead, adminsRead] = await Promise.all([
      read(false),
      read(true),
    ]);
    if (!membersRead || !adminsRead) return null;
    const members = membersRead.members;
    const admins = adminsRead.members;
    const addresses = (list: { member?: unknown }[]) =>
      list
        .map((item) => item?.member)
        .filter(
          (address): address is string =>
            typeof address === 'string' && address.length > 0
        );
    const joined = members
      .map((item: { joined?: unknown }) => Number(item?.joined))
      .filter((time: number) => Number.isFinite(time));
    return {
      members: addresses(members),
      admins: addresses(admins),
      ...(joined.length ? { latestJoined: Math.max(...joined) } : {}),
      rows: parseGroupMemberRows(membersRead) ?? [],
    };
  } catch {
    return null;
  }
};

/**
 * The restored key prompt for an admin of a private group: shown in the
 * group's chat when the group key or the admin key must be made or updated,
 * with the fee in its one button. An admin the newest key file doesn't cover
 * is asked to ask another admin, and so is one without a registered name (a
 * key update is published under one).
 */
export function GroupKeyPrompt({
  groupId,
  myAddress,
  keyState,
  hasRegisteredName = null,
}: {
  groupId: number;
  myAddress: string;
  keyState: GroupKeyStates[string] | null;
  /** Whether this account has a registered name (null: not known yet). */
  hasRegisteredName?: boolean | null;
}) {
  const { t } = useTranslation(['core', 'group']);
  const holds = useAtomValue(groupKeyPromptHoldsAtom);
  const groupName = useMemberGroupName(groupId);
  const [removals, setRemovals] = useAtom(groupKeyAdminRemovalsAtom);
  const theme = useTheme();
  const [core, setCore] = useState<PromptLists | null>(null);
  const [hidden, setHidden] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const groupRef = useRef(groupId);
  groupRef.current = groupId;

  const g = keyState?.g;
  const a = keyState?.a;
  // Read Core's lists again when the group's keys change.
  const keysText = JSON.stringify([
    g?.state,
    g?.currentKeyNumber,
    g?.recipients?.length,
    a?.state,
    a?.currentKeyNumber,
    a?.recipients?.length,
  ]);

  useEffect(() => {
    setHidden(false);
    setCore(null);
  }, [groupId]);

  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      const lists = await readGroupLists(groupId);
      if (cancelled || groupRef.current !== groupId) return;
      // A failed read keeps what was read before (nothing is shown on none).
      if (lists) setCore(lists);
      setNow(Date.now());
    };
    void refresh();
    const timer = setInterval(refresh, GROUP_KEY_PROMPT_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [groupId, keysText]);

  const holdsFor = holds.account === myAddress ? holds.holds : {};
  // A hold ends by itself: look again when the earliest one runs out.
  const nextHoldEnd = Object.values(holdsFor)
    .map((hold) => hold.until)
    .filter((until) => until > now)
    .sort((x, y) => x - y)[0];
  useEffect(() => {
    if (!nextHoldEnd) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.max(0, nextHoldEnd - Date.now()) + 50
    );
    return () => clearTimeout(timer);
  }, [nextHoldEnd]);

  // When the group key was first asked for because an admin was removed:
  // asked for until a newer group key file is loaded.
  const removalAt =
    removals.account === myAddress
      ? removals.groups[String(groupId)]
      : undefined;
  const prompts: { scope: GroupKeyScope; prompt: GroupKeyPromptValue }[] = [];
  for (const scope of ['g', 'a'] as const) {
    const prompt = groupKeyPromptFor({
      scope,
      group: g,
      admin: a,
      core,
      hold: holdsFor[`${groupId}:${scope}`],
      adminRemovalGroupAt: removalAt,
      now,
    });
    if (prompt) prompts.push({ scope, prompt });
  }
  const groupPrompt = prompts.find((item) => item.scope === 'g')?.prompt;
  const groupAskedForRemoval =
    groupPrompt?.action === 'publish' &&
    groupPrompt.reasons.includes('admin_removed');
  const groupPublishedAt = g?.newestPublishedAt ?? 0;
  useEffect(() => {
    if (!myAddress) return;
    const remember = groupAskedForRemoval && removalAt === undefined;
    const forget = removalAt !== undefined && groupPublishedAt > removalAt;
    if (!remember && !forget) return;
    setRemovals((previous) => {
      const groups = {
        ...(previous.account === myAddress ? previous.groups : {}),
      };
      if (forget) delete groups[String(groupId)];
      else groups[String(groupId)] = groupPublishedAt;
      return { account: myAddress, groups };
    });
  }, [
    groupAskedForRemoval,
    groupId,
    groupPublishedAt,
    myAddress,
    removalAt,
    setRemovals,
  ]);

  if (hidden || prompts.length === 0) return null;
  // "Ask another admin" for the group key comes with "Notify the admins"
  // (the `r` note, one per group and reason). Not for the admin key alone:
  // the note says only that its sender waits for the group key.
  const notifyScope = prompts.find(
    ({ scope, prompt }) => scope === 'g' && prompt.action === 'ask'
  )?.scope;
  // Who waits for the group key, named under its reason (the same comparison
  // as the reason: groupKeyWaiting.ts).
  const waiting =
    core && g
      ? groupKeyWaitingFor({ group: g, members: core.rows, me: myAddress })
      : null;

  return (
    <Paper
      elevation={0}
      role="status"
      sx={{
        bgcolor: theme.palette.background.paper,
        border: `1px solid ${theme.palette.divider}`,
        borderRadius: '16px',
        boxShadow: theme.shadows[8],
        display: 'flex',
        flexDirection: 'column',
        gap: 1.5,
        maxWidth: 'calc(100vw - 32px)',
        p: 2,
        width: 340,
      }}
    >
      <Box sx={{ alignItems: 'center', display: 'flex', gap: 1.25 }}>
        <Box
          aria-hidden
          sx={{
            alignItems: 'center',
            bgcolor: alpha(theme.palette.warning.main, 0.16),
            borderRadius: '10px',
            color: theme.palette.warning.main,
            display: 'flex',
            flexShrink: 0,
            height: 32,
            justifyContent: 'center',
            width: 32,
          }}
        >
          <KeyRoundedIcon fontSize="small" />
        </Box>
        <Typography
          variant="subtitle2"
          sx={{ flexGrow: 1, fontWeight: 700, minWidth: 0 }}
        >
          {t('group:key_prompt.title', { postProcess: 'capitalizeFirstChar' })}
        </Typography>
        <IconButton
          size="small"
          aria-label={t('core:action.hide', {
            postProcess: 'capitalizeFirstChar',
          })}
          onClick={() => setHidden(true)}
          sx={{ color: theme.palette.text.secondary, mr: -0.5 }}
        >
          <CloseRoundedIcon fontSize="small" />
        </IconButton>
      </Box>
      {prompts.map(({ scope, prompt }) => (
        <Box
          key={scope}
          sx={{ display: 'flex', flexDirection: 'column', gap: 1.25 }}
        >
          {prompt.action === 'ask' ? (
            <>
              <Typography
                variant="body2"
                sx={{ color: theme.palette.text.secondary }}
              >
                {t(
                  scope === 'a'
                    ? 'group:key_prompt.ask_another_admin_admin_key'
                    : 'group:key_prompt.ask_another_admin_group_key',
                  { postProcess: 'capitalizeFirstChar' }
                )}
              </Typography>
              {scope === notifyScope && (
                <NotifyAdminsButton
                  groupId={groupId}
                  groupName={groupName}
                  reason="r"
                />
              )}
            </>
          ) : (
            <>
              {prompt.reasons.map((reason) => (
                <Box
                  key={reason}
                  sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}
                >
                  <Typography
                    variant="body2"
                    sx={{ color: theme.palette.text.secondary }}
                  >
                    {t(REASON_KEYS[reason][scope], {
                      postProcess: 'capitalizeFirstChar',
                    })}
                  </Typography>
                  {scope === 'g' && reason === 'members_waiting' && waiting && (
                    <GroupKeyWaitingMembers waiting={waiting} />
                  )}
                </Box>
              ))}
              {hasRegisteredName === false ? (
                <Typography
                  variant="body2"
                  sx={{ color: theme.palette.text.secondary }}
                >
                  {t('group:key_prompt.ask_admin_with_name', {
                    postProcess: 'capitalizeFirstChar',
                  })}
                </Typography>
              ) : (
                <GroupKeyPublishButton
                  groupId={groupId}
                  scope={scope}
                  kind="update"
                />
              )}
            </>
          )}
        </Box>
      ))}
    </Paper>
  );
}
