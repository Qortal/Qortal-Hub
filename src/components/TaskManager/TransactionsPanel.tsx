/**
 * The ongoing transactions window: Hub's task records (`txListAtom`) in
 * sections, the ones on their way, the sends the node dropped and the ones
 * done, each with its kind's icon, its label and where it stands on the
 * chain. A click opens its details under it: the transaction's type, its
 * own facts (amount, share, recipient, group, name, QDN resource), fee,
 * status, block and confirmations, when it was sent, and its signature
 * with a copy button.
 * One opens at a time. A row with a signature has a button that opens the
 * transaction in Hub's Explorer and closes the window. The reads are
 * TaskManager's (useTxChainStatus), so a transaction found in a block
 * stays so while the window closes and opens again.
 */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  Box,
  Button,
  ButtonBase,
  Collapse,
  IconButton,
  Tooltip,
  Typography,
  useTheme,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import type { SvgIconComponent } from '@mui/icons-material';
import BadgeOutlinedIcon from '@mui/icons-material/BadgeOutlined';
import BoltOutlinedIcon from '@mui/icons-material/BoltOutlined';
import CloudUploadOutlinedIcon from '@mui/icons-material/CloudUploadOutlined';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ContentCopyRoundedIcon from '@mui/icons-material/ContentCopyRounded';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutline';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import GroupsOutlinedIcon from '@mui/icons-material/GroupsOutlined';
import KeyOutlinedIcon from '@mui/icons-material/KeyOutlined';
import OpenInNewRoundedIcon from '@mui/icons-material/OpenInNewRounded';
import PaymentsOutlinedIcon from '@mui/icons-material/PaymentsOutlined';
import PendingIcon from '@mui/icons-material/Pending';
import ReceiptLongOutlinedIcon from '@mui/icons-material/ReceiptLongOutlined';
import SwapHorizOutlinedIcon from '@mui/icons-material/SwapHorizOutlined';
import TaskAltIcon from '@mui/icons-material/TaskAlt';
import { useTranslation } from 'react-i18next';
import { executeEvent } from '../../utils/events';
import {
  metricLabelSx,
  metricRowSx,
  metricValueSx,
  sectionLabelSx,
  surfaceCardSx,
  textButtonSx,
} from '../NodeManager/nodeManagerLook';
import {
  CORE_TYPE_KEY,
  detailRowsOf,
  familyOf,
  isSettled,
  recordKey,
  sectionsOf,
  shortSignature,
  signatureOf,
  statusOf,
  type ChainRead,
  type CoreTx,
  type DetailRow,
  type TaskRecord,
  type TxFamily,
  type TxStatus,
} from './txWindowData';
import { familyCircleSx, statusColor } from './txWindowLook';

const FAMILY_ICON: Record<TxFamily, SvgIconComponent> = {
  payments: PaymentsOutlinedIcon,
  groups: GroupsOutlinedIcon,
  names: BadgeOutlinedIcon,
  minting: BoltOutlinedIcon,
  keys: KeyOutlinedIcon,
  qdn: CloudUploadOutlinedIcon,
  trading: SwapHorizOutlinedIcon,
  other: ReceiptLongOutlinedIcon,
};

const cap = { postProcess: 'capitalizeFirstChar' } as const;

/** Intl formatters in Hub's language, or the system's if it has none. */
function useFormats() {
  const { i18n } = useTranslation();
  const language = i18n.language;
  return useMemo(() => {
    const make = <T,>(build: (locale?: string) => T): T => {
      try {
        return build(language);
      } catch {
        return build(undefined);
      }
    };
    const number = make(
      (locale) => new Intl.NumberFormat(locale, { maximumFractionDigits: 8 })
    );
    const percent = make(
      (locale) =>
        new Intl.NumberFormat(locale, {
          maximumFractionDigits: 2,
          style: 'percent',
        })
    );
    const date = make(
      (locale) =>
        new Intl.DateTimeFormat(locale, {
          dateStyle: 'medium',
          timeStyle: 'short',
        })
    );
    const relative = make(
      (locale) => new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
    );
    const ago = (timestamp: number, now: number) => {
      const seconds = Math.round((timestamp - now) / 1000);
      if (Math.abs(seconds) < 45) return relative.format(0, 'second');
      const minutes = Math.round(seconds / 60);
      if (Math.abs(minutes) < 60) return relative.format(minutes, 'minute');
      const hours = Math.round(minutes / 60);
      if (Math.abs(hours) < 24) return relative.format(hours, 'hour');
      return relative.format(Math.round(hours / 24), 'day');
    };
    return { number, percent, date, ago };
  }, [language]);
}

/** The clock for "2 minutes ago", ticking while the window is open. */
function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

function useStatusWords() {
  const { t } = useTranslation(['core']);
  const formats = useFormats();
  return (status: TxStatus) => {
    switch (status.kind) {
      case 'sending':
        return t('core:tx_window.status.sending', cap);
      case 'checking':
        return t('core:tx_window.status.checking', cap);
      case 'failed':
        return t('core:tx_window.status.failed', cap);
      case 'unknown':
        return t('core:tx_window.status.unknown', cap);
      case 'dropped':
        return t('core:tx_window.status.dropped', cap);
      case 'waiting':
        return t('core:tx_window.status.waiting', cap);
      case 'confirmed': {
        const height = formats.number.format(status.blockHeight);
        return status.confirmations == null
          ? t('core:tx_window.status.in_block', { height, ...cap })
          : t('core:tx_window.status.in_block_confirmations', {
              count: status.confirmations,
              height,
              ...cap,
            });
      }
    }
  };
}

export interface TransactionsPanelProps {
  txList: TaskRecord[];
  reads: Record<string, ChainRead>;
  height: number | null;
  onRetry: () => void;
  onClose: () => void;
}

export function TransactionsPanel({
  txList,
  reads,
  height,
  onRetry,
  onClose,
}: TransactionsPanelProps) {
  const theme = useTheme();
  const { t } = useTranslation(['core']);
  const [open, setOpen] = useState<{
    key: string;
    groupId: string | null;
  } | null>(null);
  const now = useNow();

  // The Explorer opens a transaction for its signature, sent as User
  // search's address or name.
  const seeInExplorer = (signature: string) => {
    executeEvent('openUserLookupDrawer', { addressOrName: signature });
    onClose();
  };

  const records = (txList || []).filter(Boolean);
  // Sections by where the transaction stands, so they agree with its status.
  const { pending, dropped, done } = sectionsOf(records, reads, height);

  // The open row. A group join's record is replaced by the signed one once
  // the node answers: its details stay open on the record that took its place.
  const openKey = (() => {
    if (!open) return null;
    if (records.some((record) => recordKey(record) === open.key))
      return open.key;
    const successor =
      open.groupId != null &&
      records.find(
        (record) =>
          record.groupId != null && String(record.groupId) === open.groupId
      );
    return successor ? recordKey(successor) : null;
  })();

  const section = (label: string, list: TaskRecord[], explorable = true) =>
    list.length === 0 ? null : (
      <Box component="section" sx={{ pb: 0.5 }}>
        <Typography
          component="h3"
          sx={{ ...sectionLabelSx(theme), px: 2, pt: 1.25, pb: 0.75 }}
        >
          {label}
        </Typography>
        {list.map((record) => {
          const key = recordKey(record);
          const signature = signatureOf(record);
          const read = signature ? reads[signature] : undefined;
          return (
            <TxRow
              key={key}
              expanded={openKey === key}
              height={height}
              now={now}
              read={read}
              record={record}
              onExplore={
                signature && explorable
                  ? () => seeInExplorer(signature)
                  : undefined
              }
              onRetry={onRetry}
              onToggle={() =>
                setOpen(
                  openKey === key
                    ? null
                    : {
                        key,
                        // Only a record still waiting for its signature
                        // hands its open details on.
                        groupId:
                          !signature && record.groupId != null
                            ? String(record.groupId)
                            : null,
                      }
                )
              }
            />
          );
        })}
      </Box>
    );

  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        maxHeight: 'min(560px, 75vh)',
        minHeight: 0,
        overflow: 'hidden',
      }}
    >
      <Box
        sx={{
          alignItems: 'center',
          borderBottom: `1px solid ${alpha(theme.palette.divider, 0.6)}`,
          display: 'flex',
          flexShrink: 0,
          gap: 1,
          pl: 2,
          pr: 1,
          py: 1.25,
        }}
      >
        <Box
          sx={{
            alignItems: 'center',
            color: theme.palette.primary.main,
            display: 'flex',
            flexShrink: 0,
          }}
        >
          {pending.length > 0 ? (
            <PendingIcon fontSize="small" />
          ) : dropped.length > 0 ? (
            // A send that never happened: never the done check mark.
            <ErrorOutlineIcon
              fontSize="small"
              sx={{ color: statusColor(theme, { kind: 'dropped' }) }}
            />
          ) : (
            <TaskAltIcon fontSize="small" />
          )}
        </Box>
        <Typography
          component="h2"
          fontWeight={700}
          sx={{ flex: 1, minWidth: 0 }}
          variant="subtitle2"
        >
          {t('core:message.generic.ongoing_transactions', cap)}
        </Typography>
        {pending.length > 0 && (
          <Box
            component="span"
            sx={{
              backgroundColor: alpha(
                theme.palette.primary.main,
                theme.palette.mode === 'dark' ? 0.16 : 0.1
              ),
              borderRadius: '999px',
              color: statusColor(theme, { kind: 'waiting' }),
              flexShrink: 0,
              fontSize: '0.72rem',
              fontWeight: 700,
              px: 1,
              py: 0.25,
              whiteSpace: 'nowrap',
            }}
          >
            {t('core:tx_window.pending_count', {
              count: pending.length,
              ...cap,
            })}
          </Box>
        )}
        <IconButton
          aria-label={t('core:action.close', cap)}
          size="small"
          onClick={(event) => {
            event.stopPropagation();
            onClose();
          }}
        >
          <CloseRoundedIcon fontSize="small" />
        </IconButton>
      </Box>

      <Box sx={{ flex: 1, minHeight: 0, overflowY: 'auto', pb: 0.5 }}>
        {records.length === 0 && (
          <Typography
            sx={{
              color: theme.palette.text.secondary,
              fontSize: '0.84rem',
              px: 2,
              py: 2.5,
              textAlign: 'center',
            }}
          >
            {t('core:tx_window.empty', cap)}
          </Typography>
        )}
        {section(t('core:tx_window.section.pending', cap), pending)}
        {/* The Explorer finds nothing for a send that never reached a block. */}
        {section(t('core:tx_window.section.dropped', cap), dropped, false)}
        {section(t('core:tx_window.section.done', cap), done)}
      </Box>
    </Box>
  );
}

interface TxRowProps {
  record: TaskRecord;
  read: ChainRead | undefined;
  height: number | null;
  now: number;
  expanded: boolean;
  onToggle: () => void;
  onRetry: () => void;
  /** Opens it in the Explorer: only a row with a signature, not dropped, has one. */
  onExplore?: () => void;
}

function TxRow({
  record,
  read,
  height,
  now,
  expanded,
  onToggle,
  onRetry,
  onExplore,
}: TxRowProps) {
  const theme = useTheme();
  const { t } = useTranslation(['core']);
  const formats = useFormats();
  const statusWords = useStatusWords();
  const id = useId();
  const tx = read?.state === 'found' ? read.tx : null;
  const status = statusOf(record, read, height);
  const family = familyOf(record, tx);
  const Icon = FAMILY_ICON[family];
  // The words for done once it is under Done, as its section says.
  const label =
    (isSettled(record, status) ? record.labelDone : record.label) ??
    record.label ??
    '';
  const sentAt = Number(tx?.timestamp ?? record.timestamp);
  const isDark = theme.palette.mode === 'dark';

  const explorerLabel = t('core:tx_window.see_in_explorer', cap);

  return (
    <Box sx={{ px: 1 }}>
      {/* The row's ground holds its button and the Explorer's beside it. */}
      <Box
        sx={{
          alignItems: 'flex-start',
          backgroundColor: expanded
            ? alpha(theme.palette.primary.main, isDark ? 0.1 : 0.06)
            : 'transparent',
          border: '1px solid',
          borderColor: expanded
            ? alpha(theme.palette.primary.main, isDark ? 0.2 : 0.16)
            : 'transparent',
          borderRadius: '10px',
          display: 'flex',
          '&:hover': {
            backgroundColor: expanded
              ? alpha(theme.palette.primary.main, isDark ? 0.13 : 0.08)
              : alpha(theme.palette.text.primary, isDark ? 0.05 : 0.04),
          },
        }}
      >
        <ButtonBase
          aria-controls={`${id}-details`}
          aria-expanded={expanded}
          id={`${id}-row`}
          onClick={onToggle}
          sx={{
            alignItems: 'flex-start',
            borderRadius: '10px',
            display: 'flex',
            flex: 1,
            gap: 1.25,
            minWidth: 0,
            px: 1,
            py: 1,
            textAlign: 'left',
            '&.Mui-focusVisible': {
              outline: `2px solid ${theme.palette.primary.main}`,
              outlineOffset: -2,
            },
          }}
        >
          <Box aria-hidden sx={familyCircleSx(theme, family)}>
            <Icon />
          </Box>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography
              sx={{
                color: theme.palette.text.primary,
                fontSize: '0.86rem',
                fontWeight: 600,
                lineHeight: 1.35,
                overflowWrap: 'anywhere',
              }}
            >
              {label}
            </Typography>
            <Typography
              component="div"
              sx={{
                display: 'flex',
                flexWrap: 'wrap',
                fontSize: '0.76rem',
                gap: 0.75,
                mt: 0.25,
              }}
            >
              <Box component="span" sx={{ color: statusColor(theme, status) }}>
                {statusWords(status)}
              </Box>
              {Number.isFinite(sentAt) && sentAt > 0 && (
                <Box
                  component="span"
                  sx={{ color: alpha(theme.palette.text.secondary, 0.8) }}
                >
                  {formats.ago(sentAt, now)}
                </Box>
              )}
            </Typography>
          </Box>
          <ExpandMoreRoundedIcon
            aria-hidden
            sx={{
              color: theme.palette.text.secondary,
              flexShrink: 0,
              fontSize: 20,
              mt: 0.75,
              transform: expanded ? 'rotate(180deg)' : 'none',
              transition: 'transform 0.18s ease',
            }}
          />
        </ButtonBase>
        {onExplore && (
          <Tooltip
            arrow
            disableInteractive
            placement="left"
            title={explorerLabel}
          >
            <IconButton
              aria-label={explorerLabel}
              size="small"
              sx={{
                color: theme.palette.text.secondary,
                flexShrink: 0,
                mr: 0.5,
                mt: 1,
                '&:hover': { color: theme.palette.primary.main },
              }}
              onClick={onExplore}
            >
              <OpenInNewRoundedIcon sx={{ fontSize: 17 }} />
            </IconButton>
          </Tooltip>
        )}
      </Box>
      <Collapse in={expanded} unmountOnExit>
        <TxDetails
          id={`${id}-details`}
          labelledBy={`${id}-row`}
          record={record}
          status={status}
          tx={tx}
          onRetry={onRetry}
        />
      </Collapse>
    </Box>
  );
}

interface TxDetailsProps {
  id: string;
  labelledBy: string;
  record: TaskRecord;
  tx: CoreTx | null;
  status: TxStatus;
  onRetry: () => void;
}

function TxDetails({
  id,
  labelledBy,
  record,
  tx,
  status,
  onRetry,
}: TxDetailsProps) {
  const theme = useTheme();
  const { t } = useTranslation(['core']);
  const formats = useFormats();
  const statusWords = useStatusWords();
  const signature = signatureOf(record);
  const rows = detailRowsOf(record, tx);
  const typeRow = rows.find((row) => row.id === 'type');
  const factRows = rows.filter((row) => row.id !== 'type');

  const qort = (amount: number) =>
    t('core:tx_window.value.qort', {
      amount: formats.number.format(amount),
    });

  const valueOf = (row: DetailRow): ReactNode => {
    switch (row.id) {
      case 'type': {
        const key = CORE_TYPE_KEY[row.coreType];
        return key ? t(`core:tx_window.type.${key}`, cap) : row.coreType;
      }
      case 'amount':
        return row.assetId === 0
          ? qort(row.amount)
          : t('core:tx_window.value.asset', {
              amount: formats.number.format(row.amount),
              asset: row.assetId,
            });
      case 'share':
        return formats.percent.format(row.percent / 100);
      case 'recipient':
      case 'member':
        return row.address;
      case 'group':
        return row.name;
      case 'group_id':
        return String(row.groupId);
      case 'name':
        return row.name;
      case 'poll':
        return row.poll;
      case 'service':
        return row.service;
      case 'identifier':
        return row.identifier;
      case 'fee':
        return qort(row.fee);
      case 'sent':
        return formats.date.format(row.timestamp);
    }
  };

  // The label keeps its width; a long value wraps beside it.
  const line = (key: string, label: string, value: ReactNode) => (
    <Box
      key={key}
      sx={{
        ...metricRowSx(theme),
        gridTemplateColumns: 'auto minmax(0, 1fr)',
      }}
    >
      <Typography
        component="span"
        sx={{ ...metricLabelSx(theme), fontSize: '0.8rem' }}
      >
        {label}
      </Typography>
      <Typography
        component="span"
        sx={{ ...metricValueSx(theme), fontSize: '0.82rem' }}
      >
        {value}
      </Typography>
    </Box>
  );

  return (
    <Box
      aria-labelledby={labelledBy}
      id={id}
      role="region"
      sx={{
        ...surfaceCardSx(theme),
        // The card's own edge is too faint on the dark frame.
        borderColor: alpha(
          theme.palette.text.primary,
          theme.palette.mode === 'dark' ? 0.08 : 0.1
        ),
        mb: 1,
        ml: 5.5,
        mr: 0.5,
        mt: 0.5,
        px: 1.5,
        py: 0.25,
      }}
    >
      {typeRow &&
        line('type', t('core:tx_window.detail.type', cap), valueOf(typeRow))}
      {line(
        'status',
        t('core:tx_window.detail.status', cap),
        <Box component="span" sx={{ color: statusColor(theme, status) }}>
          {statusWords(status)}
        </Box>
      )}
      {status.kind === 'confirmed' &&
        line(
          'block',
          t('core:tx_window.detail.block', cap),
          formats.number.format(status.blockHeight)
        )}
      {status.kind === 'confirmed' &&
        status.confirmations != null &&
        line(
          'confirmations',
          t('core:tx_window.detail.confirmations', cap),
          formats.number.format(status.confirmations)
        )}
      {factRows.map((row) =>
        line(row.id, t(`core:tx_window.detail.${row.id}`, cap), valueOf(row))
      )}
      {signature &&
        line(
          'signature',
          t('core:tx_window.detail.signature', cap),
          <SignatureValue signature={signature} />
        )}
      {status.kind === 'failed' && (
        <Box sx={{ py: 0.75 }}>
          <Button size="small" sx={textButtonSx} onClick={onRetry}>
            {t('core:tx_window.retry', cap)}
          </Button>
        </Box>
      )}
    </Box>
  );
}

/** The signature, cut to its ends, with a button that copies all of it. */
function SignatureValue({ signature }: { signature: string }) {
  const theme = useTheme();
  const { t } = useTranslation(['core']);
  const [copied, setCopied] = useState<'copied' | 'failed' | null>(null);
  const timer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timer.current != null) window.clearTimeout(timer.current);
    },
    []
  );

  const copy = async () => {
    let outcome: 'copied' | 'failed' = 'failed';
    try {
      await navigator.clipboard.writeText(signature);
      outcome = 'copied';
    } catch {
      outcome = 'failed';
    }
    setCopied(outcome);
    if (timer.current != null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(null), 2_000);
  };

  const label = t('core:tx_window.copy_signature', cap);
  const tooltip =
    copied === 'copied'
      ? t('core:tx_window.signature_copied', cap)
      : copied === 'failed'
        ? t('core:tx_window.copy_failed', cap)
        : label;

  return (
    <Box
      component="span"
      sx={{ alignItems: 'center', display: 'inline-flex', gap: 0.25 }}
    >
      <Box
        component="span"
        title={signature}
        sx={{ fontFamily: 'monospace', fontSize: '0.78rem' }}
      >
        {shortSignature(signature)}
      </Box>
      <Tooltip arrow disableInteractive placement="top" title={tooltip}>
        <IconButton
          aria-label={label}
          size="small"
          sx={{ color: theme.palette.text.secondary, p: 0.5 }}
          onClick={(event) => {
            event.stopPropagation();
            void copy();
          }}
        >
          <ContentCopyRoundedIcon sx={{ fontSize: 15 }} />
        </IconButton>
      </Tooltip>
    </Box>
  );
}
