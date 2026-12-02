/**
 * What the ongoing transactions window shows about one of Hub's task
 * records (`txListAtom`): its kind, where it stands on the chain, and the
 * facts of the transaction once the node has it. Pure, so it is tested on
 * its own; the words are the window's (TransactionsPanel.tsx).
 *
 * A record is what Hub kept when it sent the transaction: the node's answer
 * spread in (its signature, fee, timestamp, the type's own fields), with
 * `type` replaced by Hub's own kind ('joined-group', 'register-name', …),
 * and `label` / `labelDone`. A record made before the node answered has no
 * signature yet.
 */

/** The transaction as Core gives it (`/transactions/signature/…`). */
export interface CoreTx {
  type?: string;
  signature?: string;
  timestamp?: number;
  fee?: string;
  blockHeight?: number;
  amount?: string;
  assetId?: number;
  recipient?: string;
  invitee?: string;
  groupId?: number;
  groupName?: string;
  name?: string;
  /** Core sends a QDN resource's service as its number (DOCUMENT_PRIVATE is 801). */
  service?: string | number;
  identifier?: string;
  sharePercent?: string;
  pollName?: string;
}

/** One of Hub's task records (`txListAtom`). */
export type TaskRecord = Record<string, any>;

/** What a read of the transaction gave. */
export type ChainRead =
  | { state: 'failed' }
  | { state: 'unknown' }
  | { state: 'found'; tx: CoreTx };

/** Where a transaction stands, as the window says it. */
export type TxStatus =
  | { kind: 'sending' }
  | { kind: 'checking' }
  | { kind: 'failed' }
  | { kind: 'unknown' }
  | { kind: 'dropped' }
  | { kind: 'waiting' }
  | { kind: 'confirmed'; blockHeight: number; confirmations: number | null };

/** The kind of thing a record is about, for its icon and colour. */
export type TxFamily =
  | 'payments'
  | 'groups'
  | 'names'
  | 'minting'
  | 'keys'
  | 'qdn'
  | 'trading'
  | 'other';

/** Hub's kind for a transaction it only knows as sent (useSentTransactions). */
export const SENT_KIND = 'sent-transaction';

/** A transaction signature: 64 bytes in base58, as the Explorer reads one. */
const BASE58_SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{86,90}$/;

/** The record's signature, when it has a well-formed one. */
export function signatureOf(record: TaskRecord | null | undefined) {
  const value = record?.signature;
  return typeof value === 'string' && BASE58_SIGNATURE.test(value)
    ? value
    : null;
}

/** The record's own key in the list (as the list has always keyed it). */
export function recordKey(record: TaskRecord) {
  return String(record?.signature ?? `${record?.type}-${record?.groupId}`);
}

const HUB_KIND_FAMILY: Record<string, TxFamily> = {
  'joining-group': 'groups',
  'joined-group': 'groups',
  'joined-group-request': 'groups',
  'join-request-accept': 'groups',
  'leave-group': 'groups',
  'created-group': 'groups',
  'updated-group': 'groups',
  'register-name': 'names',
  'add-rewardShare': 'minting',
  'remove-rewardShare': 'minting',
  'created-common-secret': 'keys',
};

const CORE_TYPE_FAMILY: Record<string, TxFamily> = {
  PAYMENT: 'payments',
  TRANSFER_ASSET: 'payments',
  MULTI_PAYMENT: 'payments',
  JOIN_GROUP: 'groups',
  LEAVE_GROUP: 'groups',
  CREATE_GROUP: 'groups',
  UPDATE_GROUP: 'groups',
  GROUP_INVITE: 'groups',
  CANCEL_GROUP_INVITE: 'groups',
  GROUP_KICK: 'groups',
  GROUP_BAN: 'groups',
  CANCEL_GROUP_BAN: 'groups',
  ADD_GROUP_ADMIN: 'groups',
  REMOVE_GROUP_ADMIN: 'groups',
  GROUP_APPROVAL: 'groups',
  SET_GROUP: 'groups',
  REGISTER_NAME: 'names',
  UPDATE_NAME: 'names',
  SELL_NAME: 'names',
  CANCEL_SELL_NAME: 'names',
  BUY_NAME: 'names',
  REWARD_SHARE: 'minting',
  TRANSFER_PRIVS: 'minting',
  ARBITRARY: 'qdn',
  DEPLOY_AT: 'trading',
  CREATE_ASSET_ORDER: 'trading',
  CANCEL_ASSET_ORDER: 'trading',
};

export function familyOf(record: TaskRecord, tx?: CoreTx | null): TxFamily {
  return (
    HUB_KIND_FAMILY[record?.type] ??
    CORE_TYPE_FAMILY[tx?.type ?? record?.txType ?? ''] ??
    'other'
  );
}

/** The i18n key (under `core:tx_window.type.`) of each type Hub sends. */
export const CORE_TYPE_KEY: Record<string, string> = {
  ADD_GROUP_ADMIN: 'add_group_admin',
  ARBITRARY: 'arbitrary',
  BUY_NAME: 'buy_name',
  CANCEL_ASSET_ORDER: 'cancel_asset_order',
  CANCEL_GROUP_BAN: 'cancel_group_ban',
  CANCEL_GROUP_INVITE: 'cancel_group_invite',
  CANCEL_SELL_NAME: 'cancel_sell_name',
  CREATE_ASSET_ORDER: 'create_asset_order',
  CREATE_GROUP: 'create_group',
  CREATE_POLL: 'create_poll',
  DEPLOY_AT: 'deploy_at',
  GROUP_APPROVAL: 'group_approval',
  GROUP_BAN: 'group_ban',
  GROUP_INVITE: 'group_invite',
  GROUP_KICK: 'group_kick',
  ISSUE_ASSET: 'issue_asset',
  JOIN_GROUP: 'join_group',
  LEAVE_GROUP: 'leave_group',
  MESSAGE: 'message',
  MULTI_PAYMENT: 'multi_payment',
  PAYMENT: 'payment',
  REGISTER_NAME: 'register_name',
  REMOVE_GROUP_ADMIN: 'remove_group_admin',
  REWARD_SHARE: 'reward_share',
  SELL_NAME: 'sell_name',
  SET_GROUP: 'set_group',
  TRANSFER_ASSET: 'transfer_asset',
  TRANSFER_PRIVS: 'transfer_privs',
  UPDATE_ASSET: 'update_asset',
  UPDATE_GROUP: 'update_group',
  UPDATE_NAME: 'update_name',
  VOTE_ON_POLL: 'vote_on_poll',
};

/**
 * Where the transaction stands. No signature: still on its way to the node.
 * A failed read never reads as "unknown": only the node's own answer says
 * it doesn't know the transaction. A send Hub found dropped (the node no
 * longer knew it long after it was sent) stays dropped unless the node has
 * it after all.
 */
export function statusOf(
  record: TaskRecord,
  read: ChainRead | undefined,
  height: number | null
): TxStatus {
  if (!signatureOf(record)) return { kind: 'sending' };
  if (record?.dropped && read?.state !== 'found') return { kind: 'dropped' };
  if (!read) return { kind: 'checking' };
  if (read.state === 'failed') return { kind: 'failed' };
  if (read.state === 'unknown') return { kind: 'unknown' };
  const blockHeight = Number(read.tx.blockHeight);
  if (!Number.isInteger(blockHeight) || blockHeight <= 0)
    return { kind: 'waiting' };
  return {
    kind: 'confirmed',
    blockHeight,
    confirmations:
      height != null && height >= blockHeight ? height - blockHeight + 1 : null,
  };
}

/**
 * Where a record goes in the window: done once its transaction is in a
 * block, still on its way while the node has it without one, and as Hub's
 * own task says otherwise (no signature yet, or no answer from the node).
 */
export function isSettled(record: TaskRecord, status: TxStatus) {
  if (status.kind === 'confirmed') return true;
  if (status.kind === 'waiting') return false;
  return Boolean(record?.done);
}

/**
 * The window's sections: the records on their way, the sends the node
 * dropped (they never reached a block, so they never happened), and the
 * ones done, each by where its transaction stands (isSettled). The
 * window's header and the bar's button both go by them, so they never
 * disagree.
 */
export function sectionsOf(
  records: TaskRecord[],
  reads: Record<string, ChainRead>,
  height: number | null
) {
  const pending: TaskRecord[] = [];
  const dropped: TaskRecord[] = [];
  const done: TaskRecord[] = [];
  for (const record of (records || []).filter(Boolean)) {
    const signature = signatureOf(record);
    const status = statusOf(
      record,
      signature ? reads[signature] : undefined,
      height
    );
    if (status.kind === 'dropped') dropped.push(record);
    else (isSettled(record, status) ? done : pending).push(record);
  }
  return { pending, dropped, done };
}

/** One fact of the transaction, for a label and value row. */
export type DetailRow =
  | { id: 'type'; coreType: string }
  | { id: 'amount'; amount: number; assetId: number }
  | { id: 'share'; percent: number }
  | { id: 'recipient'; address: string }
  | { id: 'member'; address: string }
  | { id: 'group'; name: string }
  | { id: 'group_id'; groupId: number }
  | { id: 'name'; name: string }
  | { id: 'poll'; poll: string }
  | { id: 'service'; service: string }
  | { id: 'identifier'; identifier: string }
  | { id: 'fee'; fee: number }
  | { id: 'sent'; timestamp: number };

const text = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value : null;

const amountOf = (value: unknown) => {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

const positiveInteger = (value: unknown) => {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
};

/** The names of QDN's services, by the number Core sends (its `Service` enum). */
const SERVICE_NAMES: Record<number, string> = {
  1: 'AUTO_UPDATE',
  100: 'ARBITRARY_DATA',
  120: 'QCHAT_ATTACHMENT',
  121: 'QCHAT_ATTACHMENT_PRIVATE',
  130: 'ATTACHMENT',
  131: 'ATTACHMENT_PRIVATE',
  140: 'FILE',
  141: 'FILE_PRIVATE',
  150: 'FILES',
  160: 'CHAIN_DATA',
  200: 'WEBSITE',
  300: 'GIT_REPOSITORY',
  400: 'IMAGE',
  401: 'IMAGE_PRIVATE',
  410: 'THUMBNAIL',
  420: 'QCHAT_IMAGE',
  500: 'VIDEO',
  501: 'VIDEO_PRIVATE',
  600: 'AUDIO',
  601: 'AUDIO_PRIVATE',
  610: 'QCHAT_AUDIO',
  620: 'QCHAT_VOICE',
  630: 'VOICE',
  631: 'VOICE_PRIVATE',
  640: 'PODCAST',
  700: 'BLOG',
  777: 'BLOG_POST',
  778: 'BLOG_COMMENT',
  800: 'DOCUMENT',
  801: 'DOCUMENT_PRIVATE',
  900: 'LIST',
  910: 'PLAYLIST',
  1000: 'APP',
  1100: 'METADATA',
  1110: 'JSON',
  1200: 'GIF_REPOSITORY',
  1300: 'STORE',
  1310: 'PRODUCT',
  1330: 'OFFER',
  1340: 'COUPON',
  1400: 'CODE',
  1410: 'PLUGIN',
  1420: 'EXTENSION',
  1500: 'GAME',
  1510: 'ITEM',
  1600: 'NFT',
  1700: 'DATABASE',
  1710: 'SNAPSHOT',
  1800: 'COMMENT',
  1810: 'CHAIN_COMMENT',
  1900: 'MAIL',
  1901: 'MAIL_PRIVATE',
  1910: 'MESSAGE',
  1911: 'MESSAGE_PRIVATE',
};

/** A QDN service by its name: the name Core sends, or the one for its number. */
export function serviceOf(value: unknown) {
  if (typeof value === 'number' && Number.isInteger(value))
    return SERVICE_NAMES[value] ?? String(value);
  return text(value);
}

/**
 * The facts to show, from Core's copy of the transaction once read, else
 * from what the node answered when it was sent (the record). Only the
 * fields the transaction has: a group join has no amount.
 */
export function detailRowsOf(
  record: TaskRecord,
  tx: CoreTx | null | undefined
): DetailRow[] {
  const source: CoreTx = tx ?? (signatureOf(record) ? record : {});
  const rows: DetailRow[] = [];

  // Core's type: from its copy, or as the node took it when it was sent.
  const coreType = text(tx?.type) ?? (tx ? null : text(record?.txType));
  if (coreType) rows.push({ id: 'type', coreType });

  const amount = amountOf(source.amount);
  if (amount != null)
    rows.push({
      id: 'amount',
      amount,
      assetId: Number.isInteger(Number(source.assetId))
        ? Number(source.assetId)
        : 0,
    });

  // A reward share removal is sent with a negative share: no share to show.
  const share = amountOf(source.sharePercent);
  if (share != null && share >= 0) rows.push({ id: 'share', percent: share });

  const recipient = text(source.recipient);
  if (recipient) rows.push({ id: 'recipient', address: recipient });

  const invitee = text(source.invitee);
  if (invitee) rows.push({ id: 'member', address: invitee });

  const groupName = text(source.groupName);
  if (groupName) rows.push({ id: 'group', name: groupName });

  const groupId = positiveInteger(source.groupId ?? record?.groupId);
  if (groupId != null) rows.push({ id: 'group_id', groupId });

  const name = text(source.name);
  if (name) rows.push({ id: 'name', name });

  const poll = text(source.pollName);
  if (poll) rows.push({ id: 'poll', poll });

  const service = serviceOf(source.service);
  if (service) rows.push({ id: 'service', service });

  const identifier = text(source.identifier);
  if (identifier) rows.push({ id: 'identifier', identifier });

  const fee = amountOf(source.fee);
  if (fee != null) rows.push({ id: 'fee', fee });

  const timestamp = positiveInteger(source.timestamp ?? record?.timestamp);
  if (timestamp != null) rows.push({ id: 'sent', timestamp });

  return rows;
}

/** An address cut to its ends, as the Explorer shows one: `QWWByH…MUgKx`. */
export function shortAddress(address: string) {
  return address.length > 14
    ? `${address.slice(0, 6)}…${address.slice(-5)}`
    : address;
}

/** A signature cut to its ends, as `48aQiK…tGEW3n`. */
export function shortSignature(signature: string) {
  return signature.length > 16
    ? `${signature.slice(0, 6)}…${signature.slice(-6)}`
    : signature;
}

/**
 * Asks the node for one transaction. Only Core's own "transaction unknown"
 * (error 311) means it doesn't know it; anything else that isn't the
 * transaction is a failed read.
 */
export async function readTransaction(
  base: string,
  signature: string,
  signal?: AbortSignal
): Promise<ChainRead> {
  try {
    const response = await fetch(
      `${base}/transactions/signature/${encodeURIComponent(signature)}`,
      { signal }
    );
    const body = await response.json().catch(() => null);
    if (body && body.signature === signature)
      return { state: 'found', tx: body };
    if (body && Number(body.error) === 311) return { state: 'unknown' };
    return { state: 'failed' };
  } catch {
    return { state: 'failed' };
  }
}

/** The chain's height, or null when the node doesn't say. */
export async function readHeight(base: string, signal?: AbortSignal) {
  try {
    const response = await fetch(`${base}/blocks/height`, { signal });
    if (!response.ok) return null;
    return positiveInteger((await response.text()).trim());
  } catch {
    return null;
  }
}

/** The tasks the window has seen, so it opens for new ones only. */
export interface SeenTasks {
  account: string | null;
  keys: string[];
  /** Groups whose join is on the list without its signature yet. */
  unsignedGroups: string[];
}

/**
 * Whether a task is new on its way since the window last looked, and what
 * it has seen now. A new task on its way opens the window; a task it has
 * seen doesn't, so a window the user closed stays closed until the next
 * one. The signed record of a group join that takes the place of its
 * unsigned one isn't new. Another account starts afresh.
 */
export function newTasksSince(
  seen: SeenTasks | null,
  account: string | null,
  records: TaskRecord[]
): { hasNew: boolean; next: SeenTasks } {
  const base =
    seen && seen.account === account
      ? seen
      : { account, keys: [], unsignedGroups: [] };
  const list = (records || []).filter(Boolean);
  const unsignedNow = list
    .filter((record) => !signatureOf(record) && record.groupId != null)
    .map((record) => String(record.groupId));
  const replacesSeenJoin = (record: TaskRecord) =>
    signatureOf(record) != null &&
    record.groupId != null &&
    base.unsignedGroups.includes(String(record.groupId)) &&
    !unsignedNow.includes(String(record.groupId));
  const hasNew = list.some(
    (record) =>
      !record.done &&
      !base.keys.includes(recordKey(record)) &&
      !replacesSeenJoin(record)
  );
  return {
    hasNew,
    next: { account, keys: list.map(recordKey), unsignedGroups: unsignedNow },
  };
}
