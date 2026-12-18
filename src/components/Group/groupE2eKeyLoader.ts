import {
  bytesToBase64,
  groupKeyFromEntry,
} from '../../../electron/src/reticulum-e2e';
import {
  dropGroupSendingKeys,
  setGroupSendingKey,
} from '../../lib/reticulum/e2eGroupKeys';
import type {
  E2eGroupKeyForMain,
  E2eGroupKeyNotice,
  E2eKeysNeeded,
  E2eMarkedGroupsResult,
} from '../../lib/reticulum/e2eKeysBridge';
import type {
  GroupKeyFileCache,
  GroupKeyUnionResult,
  LoadGroupKeyUnionOptions,
} from './groupKeyUnionLoader';
import {
  chatSendingKey,
  hasEntryWithRecipients,
  sendingEntry,
  type GroupKeyScope,
  type GroupKeyUnionEntry,
} from './groupKeyUnion';

/**
 * Keeps the keys of every private group the account is in loaded, and hands
 * them to main (which opens stored envelopes with them).
 *
 * For each private group: the group key, and the admin key when the account
 * is an admin. Each list is loaded again every 10 to 15 minutes; every 2
 * minutes while, in a group that encrypts, it is missing, doesn't cover this
 * account, couldn't be checked or has no sending key (a former admin's kept
 * key above every current admin's key); when a validated key notice comes;
 * and when main stores a message naming a key it lacks (at most once per
 * group every 3 minutes, then every 2 minutes until a current admin's file
 * holds that number or a higher one, or the key main named under that
 * number: a former admin's kept key isn't the key looked for). A few loads
 * run at a time. While Hub is locked it loads nothing and keeps no opened
 * key.
 *
 * After each load it sets the list's sending key (e2eGroupKeys.ts): the
 * highest key a current admin's file holds, when the newest current admin's
 * file opened for this account; none when it didn't (an older file's key may
 * have been replaced by one this account can't read), and none while a key
 * known only from a file no current admin publishes is above every current
 * admin's key, or shares the top current number and came later (new data
 * waits: `sendingKeyWithheld`). A current admin's key that file lacks, first
 * seen here after the kept key in a file newer than it, ends it whatever its
 * number; the highest such key seals (`chatSendingKey`). Sending keys go with
 * the opened keys on lock, sign-out and account switch.
 *
 * A validated key notice (main checked that an admin of the group signed it)
 * records that the group encrypts (a first key's notice once a load finds its
 * file, or finds no admin with a registered name, when no file can be found)
 * and loads its list again, at most once per list every 3 minutes.
 * When it names a key above the highest key a current admin's file holds
 * (`currentKeyNumber`, which may be above the key chat seals with),
 * the list's state says a newer key is on its way (`awaitingKey`) for 2
 * minutes, or until a current admin's file holds that number. While it
 * waits, the list is looked at every 30 seconds, so a file that reaches the
 * node after the first look still ends the wait.
 * Notices can't keep a list waiting: a number is waited for once, at most 16
 * above the highest known, and for at most 4 minutes in any 10. A key this
 * window published is waited for the same way, and looked for at once; the
 * wait says so (`own`), and like any key with recipients it is recorded once
 * a load finds its file.
 */

export type GroupKeyState =
  | 'loading'
  /** This account holds the newest key. */
  | 'covered'
  /** Keys exist, but the newest key file holds no copy for this account. */
  | 'not_covered'
  /** No key file, and the group isn't recorded as encrypting. */
  | 'no_key'
  /** Couldn't check: never treated as "no key". */
  | 'error';

export type GroupKeyErrorReason =
  | 'network'
  | 'no_admin_names'
  /** The group encrypts, but no key file was found. */
  | 'no_file'
  /** No key file was found, and the encrypting record couldn't be read. */
  | 'marker';

export type GroupKeyStateInfo = {
  state: GroupKeyState;
  errorReason?: GroupKeyErrorReason;
  /** The highest key number held (none while no key is held). */
  keyNumber?: number;
  /**
   * The highest number a current admin's file holds, and its fingerprint:
   * the key that seals new data, unless `sendingKeyWithheld` says no key
   * does, or a former admin's kept key above it was overtaken by a current
   * admin's newer key with a lower number (that one seals then: the
   * registry in e2eGroupKeys.ts). A key known only from a former admin's
   * kept file is never used to seal.
   */
  currentKeyNumber?: number;
  currentFingerprint?: string;
  newestPublishedAt?: number;
  publisher?: string;
  memberCount?: number;
  recipients?: string[];
  /** Whether this PC records the group as encrypting (null: unknown). */
  marked: boolean | null;
  /** A validated first-key notice still needs to be recorded. */
  firstKeyNoticePending?: true;
  /**
   * Whether sealed events of this group were stored on this PC (main's
   * record says `envelope_stored`): false for a group recorded only from a
   * key with recipients or a key notice, null when unknown. With the group
   * send switch off only such a group encrypts.
   */
  envelopeStored?: boolean | null;
  /**
   * A validated key notice named this key number, above the highest held:
   * new messages wait for it until `until` (ms), then go with the key held.
   * `own`: this window published it. While such a group key is waited for,
   * the group counts as encrypting (groupEncrypts), though nothing records
   * it before a load finds the file.
   */
  awaitingKey?: { keyNumber: number; until: number; own?: true };
  /**
   * With `not_covered`: the highest key known comes from a key file this
   * account kept that is newer than the newest current admin's file, so this
   * account holds every key it had (an admin can carry them into a new key).
   */
  newerKeptFile?: boolean;
  /**
   * The highest key known comes only from a key file no current admin
   * publishes, above every key in the current admins' files: no key seals
   * new data until a current admin makes a new key.
   */
  sendingKeyWithheld?: 'newest_key_not_current';
  /**
   * No key list is loaded for this group here (it isn't known yet to be one
   * of the account's private groups, e.g. before Core's group properties
   * come): only main's record that this PC records it as encrypting, so a
   * send whose group's privacy isn't known can tell whether sealed events
   * were stored here (`state` is `loading`).
   */
  recordOnly?: true;
};

export type GroupKeyStates = Record<
  string,
  { g?: GroupKeyStateInfo; a?: GroupKeyStateInfo }
>;

export type GroupKeyLoaderGroup = { groupId: number; isAdmin: boolean };

export type GroupKeyLoaderDeps = {
  account: string;
  load: (
    groupId: number,
    scope: GroupKeyScope,
    options: LoadGroupKeyUnionOptions
  ) => Promise<GroupKeyUnionResult>;
  sendKeys: (input: {
    account: string;
    group: E2eGroupKeyForMain[];
  }) => Promise<{ ok: boolean; error?: string }>;
  getMarked: () => Promise<E2eMarkedGroupsResult>;
  mark: (
    groupId: number,
    reason: 'recipients' | 'key_notice'
  ) => Promise<boolean>;
  onStates: (states: GroupKeyStates) => void;
  /**
   * The group send switch (qchatE2eGroupSend): with it on, a member the
   * newest key file leaves out waits for the key in any group, so
   * that list is looked at again as often as in a group that encrypts.
   */
  sendSwitchOn?: boolean;
  random?: () => number;
  now?: () => number;
};

export const GROUP_KEY_RELOAD_MIN_MS = 10 * 60_000;
export const GROUP_KEY_RELOAD_JITTER_MS = 5 * 60_000;
export const GROUP_KEY_RETRY_MS = 2 * 60_000;
export const GROUP_KEY_NEEDED_INTERVAL_MS = 3 * 60_000;
/** How long a key main asked for is looked for every 2 minutes. */
export const GROUP_KEY_NEEDED_RETRY_LIMIT_MS = 30 * 60_000;
/** A hand-over main refused is tried again this often, this many times. */
export const GROUP_KEY_HANDOVER_RETRY_MS = 15_000;
export const GROUP_KEY_HANDOVER_RETRIES = 8;
/** Loads running at the same time (each asks the node several things). */
export const GROUP_KEY_MAX_CONCURRENT_LOADS = 3;
/**
 * Main keeps at most this many keys per list: those a current admin's file
 * holds first (the key that seals first of all), then the highest.
 */
export const GROUP_KEY_MAX_PER_LIST = 1_024;
/** Keys main named by fingerprint that a list looks for at once, at most. */
export const GROUP_KEY_WANTED_FINGERPRINTS_MAX = 16;
/** A key notice loads each of a group's lists at most this often. */
export const GROUP_KEY_NOTICE_RELOAD_INTERVAL_MS = 3 * 60_000;
/** How long new messages wait for a key a notice named. */
export const GROUP_KEY_AWAIT_MS = 2 * 60_000;
/**
 * While new messages wait for a key, its list is looked at again this long
 * after each load ends (a few looks inside the wait).
 */
export const GROUP_KEY_AWAIT_LOOK_MS = 30_000;
/**
 * Notices can make a list wait at most this long in any
 * `GROUP_KEY_AWAIT_WINDOW_MS` (two key updates in a row each get their wait).
 */
export const GROUP_KEY_AWAIT_BUDGET_MS = 4 * 60_000;
export const GROUP_KEY_AWAIT_WINDOW_MS = 10 * 60_000;
/** A notice naming a key further above the highest known is not waited for. */
export const GROUP_KEY_NOTICE_MAX_AHEAD = 16;
/**
 * A load reads the record of encrypting groups again when the last read is
 * older than this: main records a group whose sealed events it stored
 * (`envelope_stored`) at any time.
 */
export const GROUP_KEY_MARKED_REFRESH_MS = 60_000;
/**
 * While the record has never been read (main not ready yet, a failed read),
 * it is read again this soon, then twice as late each time, up to the max.
 */
export const GROUP_KEY_MARKED_RETRY_MS = 5_000;
export const GROUP_KEY_MARKED_RETRY_MAX_MS = 60_000;
/**
 * A sealed event of a group the record doesn't say `envelope_stored` for
 * reads the record again at once, at most this often per group.
 */
export const GROUP_KEY_ENVELOPE_RECHECK_MS = 10_000;

type Slot = {
  groupId: number;
  scope: GroupKeyScope;
  timer: ReturnType<typeof setTimeout> | null;
  /** When the timer fires (null: no timer). */
  dueAt: number | null;
  /** The running load's token (null: none running). */
  inFlight: number | null;
  again: boolean;
  /** The opened keys last loaded (dropped on lock). */
  entries: GroupKeyUnionEntry[];
  /** Whether main took the keys last handed over. */
  inMain: boolean;
  /** A key number main asked for that this list doesn't hold yet (0: none). */
  wanted: number;
  wantedSince: number;
  /**
   * Keys main named by number and fingerprint (`<number>:<fingerprint>`)
   * that no current admin's file here holds yet, and since when.
   */
  wantedKeys: Map<string, number>;
  /**
   * A newer key a validated notice named (or this window published: `own`),
   * and how long to wait for it.
   */
  awaiting: { keyNumber: number; until: number; own?: true } | null;
  awaitingTimer: ReturnType<typeof setTimeout> | null;
  /** The highest key number a notice or publish was acted on for. */
  awaitedUpTo: number;
  /** When this list waited (for the budget); the last may still run. */
  awaitLog: { from: number; to: number }[];
  /**
   * A validated notice said a first key was published while no key file was
   * found: the group is recorded as encrypting once a load finds one, or
   * finds no admin with a registered name (no file can be found then).
   */
  markWhenFileFound: boolean;
  info: GroupKeyStateInfo;
};

const slotKey = (groupId: number, scope: GroupKeyScope) =>
  `${groupId}:${scope}`;

const wantedKeyId = (keyNumber: number, fingerprint: string) =>
  `${keyNumber}:${fingerprint}`;

/** Whether a current admin's file holds the key `id` (wantedKeyId) names. */
const heldByCurrentAdmin = (entries: GroupKeyUnionEntry[], id: string) =>
  entries.some(
    (item) =>
      item.current === true &&
      wantedKeyId(item.keyNumber, item.fingerprint) === id
  );

/**
 * Main's form of the keys: canonical base64, the entry's nonce kept. The
 * keys a current admin's file holds go first and say so
 * (`heldByCurrentAdmin`, which main keeps in memory only), the key that
 * seals (`chatSendingKey`) first of all; then the others, highest first. At
 * most the keys main keeps, so one list always fits one call and the key
 * that seals is always handed over, however many kept keys are above it.
 */
export function groupKeysForMain(
  groupId: number,
  scope: GroupKeyScope,
  entries: GroupKeyUnionEntry[]
): E2eGroupKeyForMain[] {
  const sealing = chatSendingKey(entries).entry;
  const ordered = [
    ...(sealing ? [sealing] : []),
    ...entries.filter((item) => item !== sealing && item.current === true),
    ...entries.filter((item) => item !== sealing && item.current !== true),
  ];
  const out: E2eGroupKeyForMain[] = [];
  for (const item of ordered) {
    if (out.length >= GROUP_KEY_MAX_PER_LIST) break;
    const key = groupKeyFromEntry(item.entry);
    if (!key) continue;
    const nonce = item.entry.nonce;
    out.push({
      groupId,
      scope,
      keyNumber: item.keyNumber,
      fingerprint: item.fingerprint,
      key: bytesToBase64(key),
      ...(typeof nonce === 'string' && nonce ? { nonce } : {}),
      ...(item.current === true ? { heldByCurrentAdmin: true as const } : {}),
    });
    key.fill(0);
  }
  return out;
}

export class GroupE2eKeyLoader {
  private readonly deps: GroupKeyLoaderDeps;
  private readonly slots = new Map<string, Slot>();
  private readonly cache: GroupKeyFileCache = new Map();
  private readonly keysNeededAt = new Map<number, number>();
  private readonly noticeReloadAt = new Map<string, number>();
  private groups = new Map<number, GroupKeyLoaderGroup>();
  private marked: Set<number> | null = null;
  /** Groups whose sealed events main stored (null: unknown). */
  private envelopeStored: Set<number> | null = null;
  private markedReadAt = 0;
  private markedRead: Promise<boolean> | null = null;
  private markedRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private markedRetryDelay = GROUP_KEY_MARKED_RETRY_MS;
  /** When a sealed event last made a group's record be read again. */
  private readonly envelopeSeenAt = new Map<number, number>();
  private lastPublished = '';
  private runs = 0;
  private locked = false;
  private disposed = false;
  /** Bumped on lock and dispose: loads started before are dropped. */
  private generation = 0;
  private loadsRunning = 0;
  private readonly loadQueue: (() => void)[] = [];
  private handoverTimer: ReturnType<typeof setTimeout> | null = null;
  private handoverTries = 0;

  constructor(deps: GroupKeyLoaderDeps) {
    this.deps = deps;
  }

  private now() {
    return (this.deps.now ?? Date.now)();
  }

  private active() {
    return !this.disposed && !this.locked && !!this.deps.account;
  }

  /** The private groups the account is in, and whether it is an admin. */
  setGroups(groups: GroupKeyLoaderGroup[]) {
    if (this.disposed) return;
    const next = new Map<number, GroupKeyLoaderGroup>();
    for (const group of groups) {
      if (Number.isSafeInteger(group?.groupId) && group.groupId > 0)
        next.set(group.groupId, {
          groupId: group.groupId,
          isAdmin: !!group.isAdmin,
        });
    }
    this.groups = next;
    // Lists no longer wanted: stop them and forget their keys.
    for (const [key, slot] of [...this.slots]) {
      const group = next.get(slot.groupId);
      if (!group || (slot.scope === 'a' && !group.isAdmin)) {
        this.stopSlot(slot);
        this.clearAwaiting(slot);
        slot.entries = [];
        this.setSendingKey(slot);
        this.slots.delete(key);
      }
    }
    for (const group of next.values()) {
      this.ensureSlot(group.groupId, 'g');
      if (group.isAdmin) this.ensureSlot(group.groupId, 'a');
    }
    // The record is read even with no list to load: a group whose privacy
    // isn't known yet still needs it (states() carries it).
    this.readRecordIfDue();
    this.publish();
  }

  /** Reads the record when it never was, or the last read is old. */
  private readRecordIfDue() {
    if (!this.active()) return;
    if (
      this.marked !== null &&
      this.now() - this.markedReadAt < GROUP_KEY_MARKED_REFRESH_MS
    )
      return;
    void this.refreshMarked();
  }

  private ensureSlot(groupId: number, scope: GroupKeyScope) {
    const key = slotKey(groupId, scope);
    if (this.slots.has(key)) return;
    const slot: Slot = {
      groupId,
      scope,
      timer: null,
      dueAt: null,
      inFlight: null,
      again: false,
      entries: [],
      inMain: false,
      wanted: 0,
      wantedSince: 0,
      wantedKeys: new Map(),
      awaiting: null,
      awaitingTimer: null,
      awaitedUpTo: 0,
      awaitLog: [],
      markWhenFileFound: false,
      info: {
        state: 'loading',
        marked: this.markedState(groupId),
        envelopeStored: this.envelopeStoredState(groupId),
      },
    };
    this.slots.set(key, slot);
    if (this.active()) void this.run(slot);
  }

  private markedState(groupId: number): boolean | null {
    return this.marked ? this.marked.has(groupId) : null;
  }

  /** Whether main stored sealed events of the group (null: unknown). */
  private envelopeStoredState(groupId: number): boolean | null {
    if (!this.marked) return null;
    if (!this.marked.has(groupId)) return false;
    return this.envelopeStored ? this.envelopeStored.has(groupId) : null;
  }

  private stopSlot(slot: Slot) {
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    slot.dueAt = null;
  }

  private schedule(slot: Slot, delayMs: number) {
    this.stopSlot(slot);
    if (!this.active()) return;
    slot.dueAt = this.now() + delayMs;
    slot.timer = setTimeout(() => {
      slot.timer = null;
      slot.dueAt = null;
      void this.run(slot);
    }, delayMs);
  }

  /**
   * 10 to 15 minutes once a list is settled, or in a group that isn't
   * recorded as encrypting (nothing there waits for its key; main's requests
   * and key notices load it sooner), except, with the send switch on, a list
   * whose newest key file leaves this account out: sends wait for the key
   * there whether or not the group is recorded, and a key file
   * from an admin on an older Hub comes without a notice. 2 minutes while a
   * group that encrypts (or may: its record couldn't be read) lacks its key
   * or couldn't be checked, and while main waits for a key number, or a key
   * it named by fingerprint, that no current admin's file here holds. A
   * covered list counts as settled only while its sending key isn't
   * withheld: while a former admin's kept key is above every current admin's
   * key no key seals, and a current admin's new key may come without a
   * notice.
   */
  private nextDelay(slot: Slot) {
    const info = slot.info;
    const settled =
      (info.state === 'covered' && info.sendingKeyWithheld === undefined) ||
      info.state === 'no_key';
    const sendWaitsForKey =
      this.deps.sendSwitchOn === true && info.state === 'not_covered';
    if (
      slot.wanted === 0 &&
      slot.wantedKeys.size === 0 &&
      (settled || (info.marked === false && !sendWaitsForKey))
    ) {
      const random = (this.deps.random ?? Math.random)();
      return (
        GROUP_KEY_RELOAD_MIN_MS +
        Math.floor(random * GROUP_KEY_RELOAD_JITTER_MS)
      );
    }
    return GROUP_KEY_RETRY_MS;
  }

  /**
   * When a list is looked at after a load: as `nextDelay` says, but every 30
   * seconds while new messages wait for a newer key, so the wait can end
   * with a file that reaches the node after the first look.
   */
  private lookDelay(slot: Slot) {
    const delay = this.nextDelay(slot);
    return slot.awaiting ? Math.min(delay, GROUP_KEY_AWAIT_LOOK_MS) : delay;
  }

  /**
   * Reads which groups this PC records as encrypting. Answers whether the
   * read succeeded; one read at a time, shared by every list that asks. A
   * read puts the record into every list's state at once (a list still on
   * its load included) and publishes it; while the record has never been
   * read, a failed read is tried again within seconds.
   */
  private refreshMarked(): Promise<boolean> {
    if (this.markedRead) return this.markedRead;
    const read = (async () => {
      const result = await this.deps.getMarked().catch(() => null);
      if (this.disposed) return false;
      if (!result || result.ok !== true) {
        this.scheduleMarkedRetry();
        return false;
      }
      const merged = new Set<number>(
        (result as { groupIds: number[] }).groupIds
      );
      // A mark made here stays known even if the read raced it.
      for (const id of this.marked ?? []) merged.add(id);
      this.marked = merged;
      // Records only ever become `envelope_stored`: keep what an earlier
      // read said. A main that doesn't say leaves it unknown.
      const stored = (result as { envelopeStoredGroupIds?: unknown })
        .envelopeStoredGroupIds;
      if (Array.isArray(stored)) {
        const next = new Set<number>(
          stored.filter(
            (id): id is number => Number.isSafeInteger(id) && id > 0
          )
        );
        for (const id of this.envelopeStored ?? []) next.add(id);
        this.envelopeStored = next;
      } else {
        this.envelopeStored = null;
      }
      this.markedReadAt = this.now();
      this.markedRetryDelay = GROUP_KEY_MARKED_RETRY_MS;
      if (this.markedRetryTimer) clearTimeout(this.markedRetryTimer);
      this.markedRetryTimer = null;
      for (const slot of this.slots.values()) this.applyRecord(slot);
      this.publish();
      return true;
    })();
    this.markedRead = read;
    void read.finally(() => {
      if (this.markedRead === read) this.markedRead = null;
    });
    return read;
  }

  /**
   * Reads the record now, whatever the age of the last read. A read already
   * running may have started before the change this asks about, so another
   * read follows it.
   */
  async refreshRecord(): Promise<boolean> {
    if (!this.active()) return false;
    const running = this.markedRead;
    if (running) await running.catch(() => false);
    if (!this.active()) return false;
    return this.refreshMarked();
  }

  /** The record has never been read: read it again soon, then less often. */
  private scheduleMarkedRetry() {
    if (this.markedRetryTimer || this.marked !== null || !this.active()) return;
    const delay = this.markedRetryDelay;
    this.markedRetryDelay = Math.min(delay * 2, GROUP_KEY_MARKED_RETRY_MAX_MS);
    const generation = this.generation;
    this.markedRetryTimer = setTimeout(() => {
      this.markedRetryTimer = null;
      if (generation !== this.generation || !this.active()) return;
      if (this.marked === null) void this.refreshMarked();
    }, delay);
  }

  /**
   * Puts the record's last read into a list's state, as its next load would:
   * whether the group is recorded and its sealed events were stored here,
   * and what a missing key file means now that the record is known. A list
   * that now waits for its key file is looked for every 2 minutes.
   */
  private applyRecord(slot: Slot) {
    const marked = this.markedState(slot.groupId);
    const envelopeStored = this.envelopeStoredState(slot.groupId);
    const info = slot.info;
    let next: GroupKeyStateInfo = info;
    if (
      marked !== null &&
      info.state === 'error' &&
      info.errorReason === 'marker'
    ) {
      const { errorReason: _marker, ...rest } = info;
      next = marked
        ? { ...rest, state: 'error', errorReason: 'no_file' }
        : { ...rest, state: 'no_key' };
    } else if (marked === true && info.state === 'no_key') {
      next = { ...info, state: 'error', errorReason: 'no_file' };
    }
    if (next.marked !== marked || next.envelopeStored !== envelopeStored)
      next = { ...next, marked, envelopeStored };
    if (next === info) return;
    slot.info = next;
    if (slot.inFlight === null && slot.dueAt !== null) {
      const delay = this.nextDelay(slot);
      if (slot.dueAt > this.now() + delay) this.schedule(slot, delay);
    }
  }

  /**
   * The window got a sealed event of this group (scope `g` or `a`): main
   * recorded the group as `envelope_stored` when it stored it. Unless the
   * record already says so here, it is read again now (at most once per
   * group every 10 seconds), so a group that now encrypts stops sending
   * plain at once rather than at its next load.
   */
  envelopeSeen(groupId: number) {
    if (!this.active() || !Number.isSafeInteger(groupId) || groupId <= 0)
      return;
    if (this.envelopeStoredState(groupId) === true) return;
    const now = this.now();
    const last = this.envelopeSeenAt.get(groupId);
    if (last !== undefined && now - last < GROUP_KEY_ENVELOPE_RECHECK_MS)
      return;
    this.envelopeSeenAt.set(groupId, now);
    void this.refreshRecord();
  }

  private stateFrom(
    result: GroupKeyUnionResult,
    previous: GroupKeyStateInfo,
    marked: boolean | null,
    envelopeStored: boolean | null
  ): GroupKeyStateInfo {
    // The key that seals is known only when the newest current admin's file
    // opened: when it didn't, a current key from an older file may already
    // have been replaced by a newer one this account can't read.
    const sending =
      result.status === 'ok' ? sendingEntry(result.entries) : undefined;
    // A key above every current admin's key, known only from a file no
    // current admin publishes: nothing seals until a current admin's key
    // that file doesn't hold comes in a newer file, whatever its number.
    // Decided where a load named the newest key: an opened list (with or
    // without a current admin's file), or a newer kept file above a newest
    // current file this account can't open.
    const withheld =
      (result.status === 'ok' ||
        (result.status === 'not_in_file' && result.newerKeptFile === true)) &&
      chatSendingKey(result.entries).withheld;
    const details = {
      ...(result.entries[0] ? { keyNumber: result.entries[0].keyNumber } : {}),
      ...(sending
        ? {
            currentKeyNumber: sending.keyNumber,
            currentFingerprint: sending.fingerprint,
          }
        : {}),
      ...(result.newestPublishedAt !== undefined
        ? { newestPublishedAt: result.newestPublishedAt }
        : {}),
      ...(result.publisher ? { publisher: result.publisher } : {}),
      ...(result.memberCount !== undefined
        ? { memberCount: result.memberCount }
        : {}),
      ...(result.recipients ? { recipients: result.recipients } : {}),
      ...(result.status === 'not_in_file' && result.newerKeptFile === true
        ? { newerKeptFile: true }
        : {}),
      ...(withheld
        ? { sendingKeyWithheld: 'newest_key_not_current' as const }
        : {}),
      marked,
      envelopeStored,
    };
    switch (result.status) {
      case 'ok':
        return { state: 'covered', ...details };
      case 'not_in_file':
        return { state: 'not_covered', ...details };
      case 'no_file':
        // "No key" only where the group is known not to encrypt: a file that
        // can't be found in a group that does (or may) means waiting.
        if (marked === true)
          return { state: 'error', errorReason: 'no_file', ...details };
        if (marked === null)
          return { state: 'error', errorReason: 'marker', ...details };
        return { state: 'no_key', ...details };
      case 'no_admin_names':
        return { state: 'error', errorReason: 'no_admin_names', ...details };
      default: {
        // A failed reload doesn't take back what an earlier load found,
        // unless it saw a newer key file than that load did: then the newest
        // key isn't known, and the list couldn't be checked.
        if (this.failedReloadKeeps(result, previous))
          return { ...previous, marked, envelopeStored };
        return { state: 'error', errorReason: 'network', ...details };
      }
    }
  }

  /** A failed reload that keeps what the earlier load found (`stateFrom`). */
  private failedReloadKeeps(
    result: GroupKeyUnionResult,
    previous: GroupKeyStateInfo
  ): boolean {
    const newerFile =
      result.newestPublishedAt !== undefined &&
      result.newestPublishedAt > (previous.newestPublishedAt ?? 0);
    return (
      !newerFile &&
      (previous.state === 'covered' || previous.state === 'not_covered')
    );
  }

  /** Whether this load's answer keeps the list's earlier state and keys. */
  private keepsEarlierState(result: GroupKeyUnionResult, slot: Slot): boolean {
    return (
      result.status === 'network' && this.failedReloadKeeps(result, slot.info)
    );
  }

  private async acquireLoad(): Promise<void> {
    if (this.loadsRunning < GROUP_KEY_MAX_CONCURRENT_LOADS) {
      this.loadsRunning++;
      return;
    }
    await new Promise<void>((resolve) => this.loadQueue.push(resolve));
  }

  private releaseLoad() {
    const next = this.loadQueue.shift();
    if (next) next();
    else this.loadsRunning--;
  }

  private async run(slot: Slot): Promise<void> {
    if (!this.active()) return;
    if (slot.inFlight !== null) {
      slot.again = true;
      return;
    }
    this.stopSlot(slot);
    const token = ++this.runs;
    slot.inFlight = token;
    slot.again = false;
    const generation = this.generation;
    const account = this.deps.account;
    const isCurrent = () =>
      generation === this.generation &&
      this.active() &&
      this.slots.get(slotKey(slot.groupId, slot.scope)) === slot;
    try {
      if (
        this.marked === null ||
        this.now() - this.markedReadAt >= GROUP_KEY_MARKED_REFRESH_MS
      )
        await this.refreshMarked();
      if (!isCurrent()) return;
      let result: GroupKeyUnionResult;
      await this.acquireLoad();
      try {
        if (!isCurrent()) return;
        result = await this.deps
          .load(slot.groupId, slot.scope, {
            account,
            cache: this.cache,
            isCurrent,
          })
          .catch(
            (): GroupKeyUnionResult => ({
              status: 'network',
              groupId: slot.groupId,
              scope: slot.scope,
              entries: [],
              collisions: [],
            })
          );
      } finally {
        this.releaseLoad();
      }
      if (!isCurrent() || result.aborted) return;
      // No admin has a registered name, so no admin's key file can be found,
      // but a kept file didn't open and may hold a newer key: "couldn't
      // check", as a network failure (an unrecorded group with no admin's
      // name is otherwise plain: groupEncrypts).
      if (result.status === 'no_admin_names' && result.keptUnread === true)
        result = { ...result, status: 'network' };

      // A failed reload that keeps the earlier state keeps its keys too (and
      // its sending key, below): it opened only the kept files, so handing
      // them over would tell main that no current admin's file holds the key
      // chat still seals with, and main could let it go.
      if (result.entries.length > 0 && !this.keepsEarlierState(result, slot)) {
        slot.entries = result.entries;
        await this.handOver(slot, isCurrent);
        if (!isCurrent()) return;
      }
      // A key published by an updated Hub lists its recipients: from then on
      // the group encrypts, and this PC records it.
      if (
        slot.scope === 'g' &&
        this.markedState(slot.groupId) !== true &&
        hasEntryWithRecipients(result.entries)
      ) {
        if (await this.deps.mark(slot.groupId, 'recipients').catch(() => false))
          this.addMarked(slot.groupId);
        if (!isCurrent()) return;
      }
      let marked = this.markedState(slot.groupId);
      if (result.status === 'no_file') {
        // Decided from a fresh read: an older one may predate the record. A
        // failed read leaves it unknown, unless this PC recorded it already
        // (records are never taken back).
        const read = await this.refreshMarked();
        if (!isCurrent()) return;
        marked =
          read || this.marked?.has(slot.groupId)
            ? this.markedState(slot.groupId)
            : null;
      }
      const previous = slot.info;
      const envelopeStored =
        marked === null
          ? null
          : marked === false
            ? false
            : this.envelopeStoredState(slot.groupId);
      slot.info = this.stateFrom(result, slot.info, marked, envelopeStored);
      // The wait for a key stays in the state while this load goes on: the
      // record below waits for main, and states published meanwhile (another
      // list's load) must still say the group waits.
      this.applyAwaiting(slot);
      // The sending key: from a load whose newest current admin's file
      // opened; none when it didn't, or when the list couldn't be checked
      // (a failed reload that keeps the earlier state keeps its key too).
      // None either while a key no current admin publishes is above every
      // current admin's key and no newer current admin's key ended that wait
      // yet: the old copy goes too.
      if (result.status === 'ok')
        this.setSendingKey(slot, slot.info.sendingKeyWithheld !== undefined);
      else if (
        !(
          result.status === 'network' &&
          slot.info.state === previous.state &&
          (previous.state === 'covered' || previous.state === 'not_covered')
        )
      )
        this.setSendingKey(slot, true);
      // A first key a notice named: recorded once a load finds a key file,
      // or finds no admin with a registered name. No file can be found then,
      // though the admin's may be up under a name that admin no longer holds,
      // and the notice (an admin signed it) says one was published.
      if (
        slot.markWhenFileFound &&
        (result.status === 'not_in_file' ||
          result.status === 'no_admin_names' ||
          (result.status === 'ok' &&
            result.entries.some((item) => item.current === true)))
      ) {
        if (this.markedState(slot.groupId) === true)
          slot.markWhenFileFound = false;
        // Tried again on the next load while recording fails: with no admin's
        // name, the record is all that keeps the group from going plain.
        else if (
          await this.deps.mark(slot.groupId, 'key_notice').catch(() => false)
        ) {
          if (!isCurrent()) return;
          slot.markWhenFileFound = false;
          this.addMarked(slot.groupId);
        } else if (!isCurrent()) return;
      }
      // A key looked for is held once a current admin's file holds that
      // number or a higher one, never by a former admin's kept key above it
      // (a current admin's new key may be numbered below such a key).
      const held = sendingEntry(slot.entries)?.keyNumber ?? 0;
      // A newer key is waited for until the key that seals is that one.
      const sendingNumber =
        result.status === 'ok'
          ? (sendingEntry(slot.entries)?.keyNumber ?? 0)
          : 0;
      if (slot.awaiting && sendingNumber >= slot.awaiting.keyNumber)
        this.clearAwaiting(slot);
      this.applyAwaiting(slot);
      if (
        slot.wanted > 0 &&
        (held >= slot.wanted ||
          this.now() - slot.wantedSince >= GROUP_KEY_NEEDED_RETRY_LIMIT_MS)
      ) {
        slot.wanted = 0;
        slot.wantedSince = 0;
      }
      // A key main named by fingerprint is held once a current admin's file
      // holds it under that number; never by a former admin's kept file.
      for (const [id, since] of [...slot.wantedKeys]) {
        if (
          heldByCurrentAdmin(slot.entries, id) ||
          this.now() - since >= GROUP_KEY_NEEDED_RETRY_LIMIT_MS
        )
          slot.wantedKeys.delete(id);
      }
      this.publish();
    } finally {
      if (slot.inFlight === token) slot.inFlight = null;
      if (isCurrent() && slot.inFlight === null) {
        if (slot.again) void this.run(slot);
        else this.schedule(slot, this.lookDelay(slot));
      }
    }
  }

  /**
   * The list's sending key, from what it holds: the highest entry a current
   * admin's file holds, or, past a former admin's kept key, the highest
   * current admin's key that ended its wait, or none.
   */
  private setSendingKey(slot: Slot, none = false) {
    const sending = none ? undefined : chatSendingKey(slot.entries).entry;
    const key = sending ? groupKeyFromEntry(sending.entry) : null;
    setGroupSendingKey({
      account: this.deps.account,
      groupId: slot.groupId,
      scope: slot.scope,
      key:
        sending && key
          ? {
              keyNumber: sending.keyNumber,
              fingerprint: sending.fingerprint,
              key,
            }
          : null,
    });
    key?.fill(0);
  }

  /**
   * Hands a list's keys to main. A refusal (main starting, the account not
   * registered there yet) is tried again shortly.
   */
  private async handOver(slot: Slot, isCurrent: () => boolean): Promise<void> {
    if (slot.entries.length === 0) return;
    const answer = await this.deps
      .sendKeys({
        account: this.deps.account,
        group: groupKeysForMain(slot.groupId, slot.scope, slot.entries),
      })
      .catch(() => ({ ok: false, error: 'ipc' }));
    if (!isCurrent()) return;
    if (answer?.ok === true) {
      slot.inMain = true;
      this.handoverTries = 0;
      return;
    }
    slot.inMain = false;
    // No main to hand keys to (browser, tests): nothing to try again.
    if (answer?.error === 'unavailable') return;
    this.retryHandOver();
  }

  private retryHandOver() {
    if (this.handoverTimer || !this.active()) return;
    if (this.handoverTries >= GROUP_KEY_HANDOVER_RETRIES) return;
    const generation = this.generation;
    this.handoverTimer = setTimeout(() => {
      this.handoverTimer = null;
      if (generation !== this.generation || !this.active()) return;
      this.handoverTries++;
      for (const slot of this.slots.values()) {
        if (slot.inMain || slot.entries.length === 0) continue;
        void this.handOver(slot, () => this.slotCurrent(slot, generation));
      }
    }, GROUP_KEY_HANDOVER_RETRY_MS);
  }

  private slotCurrent(slot: Slot, generation: number) {
    return (
      generation === this.generation &&
      this.active() &&
      this.slots.get(slotKey(slot.groupId, slot.scope)) === slot
    );
  }

  private addMarked(groupId: number) {
    if (!this.marked) this.marked = new Set();
    this.marked.add(groupId);
    for (const slot of this.slots.values()) {
      if (slot.groupId === groupId)
        slot.info = {
          ...slot.info,
          marked: true,
          envelopeStored: this.envelopeStoredState(groupId),
        };
    }
  }

  /** Loads a group's lists again now (Retry, or a key notice). */
  reload(groupId: number, scope?: GroupKeyScope) {
    if (!this.active()) return;
    for (const slot of this.slots.values()) {
      if (slot.groupId === groupId && (!scope || slot.scope === scope))
        void this.run(slot);
    }
  }

  /**
   * `GROUP_KEY_NOTICE_EVENT` for a group: the group encrypts from now on, and
   * its keys are loaded again. Validated key notices from main go to
   * `groupKeyNotice` instead.
   */
  async keyNotice(groupId: number): Promise<void> {
    if (!this.active() || !this.groups.has(groupId)) return;
    const generation = this.generation;
    if (await this.deps.mark(groupId, 'key_notice').catch(() => false)) {
      if (generation !== this.generation || !this.active()) return;
      this.addMarked(groupId);
      this.publish();
    }
    this.reload(groupId);
  }

  /**
   * A key notice main validated (an admin of the group signed it). The group
   * key's notice records that the group encrypts. The list is loaded again,
   * at most once per list every 3 minutes (a notice inside that window loads
   * it at the window's end, or within 30 seconds while the list waits for a
   * key). Answers whether new messages now wait for the key it names (above
   * the highest key a current admin's file holds; see the class comment for
   * the limits). An admin key notice counts only where this account is an
   * admin.
   */
  groupKeyNotice(notice: E2eGroupKeyNotice): boolean {
    if (!this.active() || !notice) return false;
    // A list is loaded only for a group the account is in, and its admin key
    // only where it is an admin: no list, nothing to do.
    const slot = this.slots.get(slotKey(notice.groupId, notice.scope));
    if (!slot) return false;
    const generation = this.generation;
    if (notice.scope === 'g' && this.markedState(notice.groupId) !== true) {
      // A first key whose file hasn't been found yet is recorded once a load
      // finds it: a publish that never lands can't leave the group recorded
      // as encrypting with no key file at all. Or once the notice's load
      // finds no admin with a registered name (below): no file can be found
      // then, so the notice alone records it.
      const fileFound =
        slot.info.state === 'covered' || slot.info.state === 'not_covered';
      if (notice.kind === 'f' && !fileFound) slot.markWhenFileFound = true;
      else
        void this.deps
          .mark(notice.groupId, 'key_notice')
          .catch(() => false)
          .then((marked) => {
            if (!marked || generation !== this.generation || !this.active())
              return;
            this.addMarked(notice.groupId);
            this.publish();
          });
    }
    // Compared with the highest key a current admin's file holds
    // (`currentKeyNumber`), not with a key known only from a former admin's
    // kept file; it may be above the key chat seals with.
    const held = slot.info.currentKeyNumber ?? 0;
    const known = Math.max(
      held,
      slot.info.keyNumber ?? 0,
      slot.entries[0]?.keyNumber ?? 0
    );
    const now = this.now();
    // Each number is acted on once (a wait running for it, or one that ran,
    // isn't started again or made longer), and only a few above the highest
    // known: notices can't keep new messages waiting, nor the list loading.
    let waits = false;
    if (
      notice.keyNumber > held &&
      notice.keyNumber >
        Math.max(slot.awaiting?.keyNumber ?? 0, slot.awaitedUpTo) &&
      notice.keyNumber <= known + GROUP_KEY_NOTICE_MAX_AHEAD
    ) {
      slot.awaitedUpTo = notice.keyNumber;
      const allowed = this.awaitAllowance(slot, now);
      if (allowed > 0) {
        this.setAwaiting(
          slot,
          notice.keyNumber,
          now + Math.min(GROUP_KEY_AWAIT_MS, allowed)
        );
        waits = true;
      }
      // Looked for every 2 minutes until held, as a key main asks for.
      if (notice.keyNumber > slot.wanted) slot.wanted = notice.keyNumber;
      if (slot.wantedSince === 0) slot.wantedSince = now;
      this.publish();
    }
    const reloadKey = slotKey(notice.groupId, notice.scope);
    const last = this.noticeReloadAt.get(reloadKey);
    if (
      last !== undefined &&
      now - last < GROUP_KEY_NOTICE_RELOAD_INTERVAL_MS
    ) {
      const windowEnd = last + GROUP_KEY_NOTICE_RELOAD_INTERVAL_MS - now;
      // A list that waits for a key is looked at inside the wait.
      const delay = slot.awaiting
        ? Math.min(windowEnd, GROUP_KEY_AWAIT_LOOK_MS)
        : windowEnd;
      if (
        slot.inFlight === null &&
        (slot.dueAt === null || slot.dueAt > now + delay)
      )
        this.schedule(slot, delay);
      return waits;
    }
    this.noticeReloadAt.set(reloadKey, now);
    void this.run(slot);
    return waits;
  }

  /**
   * This window published a key for a list: new messages wait for it as for
   * a notice's (2 minutes, or until it seals), and the list is loaded now,
   * not held back by the limits on main's requests. The key isn't used
   * before a load finds it. The wait is marked as this window's own: a group
   * that didn't encrypt counts as encrypting while it runs, so its messages
   * wait for the key rather than go out plain. Nothing is recorded before a
   * load finds the file (its entry lists recipients): a publish that never
   * lands leaves no record. Answers whether the list waits for it.
   */
  ownPublish(published: {
    groupId: number;
    scope: GroupKeyScope;
    keyNumber: number;
  }): boolean {
    if (!this.active()) return false;
    const group = this.groups.get(published?.groupId);
    if (!group || (published.scope === 'a' && !group.isAdmin)) return false;
    const slot = this.slots.get(slotKey(published.groupId, published.scope));
    if (!slot || !Number.isSafeInteger(published.keyNumber)) return false;
    const now = this.now();
    let waits = false;
    if (
      published.keyNumber > (slot.info.currentKeyNumber ?? 0) &&
      published.keyNumber > (slot.awaiting?.keyNumber ?? 0)
    ) {
      slot.awaitedUpTo = Math.max(slot.awaitedUpTo, published.keyNumber);
      this.setAwaiting(
        slot,
        published.keyNumber,
        now + GROUP_KEY_AWAIT_MS,
        true
      );
      waits = true;
    }
    if (published.keyNumber > slot.wanted) slot.wanted = published.keyNumber;
    if (slot.wantedSince === 0) slot.wantedSince = now;
    this.publish();
    void this.run(slot);
    return waits;
  }

  /** How long a new wait of this list may last (0: none), by the budget. */
  private awaitAllowance(slot: Slot, now: number) {
    const from = now - GROUP_KEY_AWAIT_WINDOW_MS;
    slot.awaitLog = slot.awaitLog.filter((item) => item.to > from);
    const used = slot.awaitLog.reduce(
      (sum, item) =>
        sum + Math.max(0, Math.min(item.to, now) - Math.max(item.from, from)),
      0
    );
    return GROUP_KEY_AWAIT_BUDGET_MS - used;
  }

  /** Ends the running wait's entry in the budget's log at `now`. */
  private closeAwaitLog(slot: Slot) {
    const last = slot.awaitLog[slot.awaitLog.length - 1];
    if (last && last.to > this.now()) last.to = this.now();
  }

  private setAwaiting(
    slot: Slot,
    keyNumber: number,
    until: number,
    own = false
  ) {
    if (slot.awaitingTimer) clearTimeout(slot.awaitingTimer);
    this.closeAwaitLog(slot);
    slot.awaitLog.push({ from: this.now(), to: until });
    slot.awaiting = own
      ? { keyNumber, until, own: true }
      : { keyNumber, until };
    const generation = this.generation;
    slot.awaitingTimer = setTimeout(
      () => {
        slot.awaitingTimer = null;
        if (generation !== this.generation || this.disposed) return;
        slot.awaiting = null;
        this.applyAwaiting(slot);
        this.publish();
      },
      Math.max(0, until - this.now())
    );
    this.applyAwaiting(slot);
  }

  private clearAwaiting(slot: Slot) {
    if (slot.awaitingTimer) clearTimeout(slot.awaitingTimer);
    if (slot.awaiting) this.closeAwaitLog(slot);
    slot.awaitingTimer = null;
    slot.awaiting = null;
    this.applyAwaiting(slot);
  }

  /** Puts the slot's wait for a newer key into its state (or takes it out). */
  private applyAwaiting(slot: Slot) {
    const { awaitingKey: _previous, ...rest } = slot.info;
    slot.info = slot.awaiting
      ? { ...rest, awaitingKey: { ...slot.awaiting } }
      : rest;
  }

  /**
   * Main stored a message naming a key number above the highest it holds,
   * or (with a fingerprint) a key it doesn't hold under a number at or below
   * that. Loads that list again, at most once per group every 3 minutes (a
   * request inside that window waits for its end), and the admin key only
   * for an admin. A number at or below the highest here is handed over again
   * (main started again); nothing more is needed when an entry here holds
   * that number, or, for a key named by fingerprint, when a current admin's
   * file here holds that key under that number. Otherwise the list is looked
   * for every 2 minutes (up to 30 minutes) until a current admin's file holds
   * the number (or a higher one), or that key under that number: a key held
   * only in a former admin's kept file isn't the key looked for. At most 16
   * keys named by fingerprint are looked for per list, the oldest dropped.
   */
  keysNeeded(need: E2eKeysNeeded) {
    if (!this.active()) return;
    const group = this.groups.get(need?.groupId);
    if (!group) return;
    if (need.scope === 'a' && !group.isAdmin) return;
    const slot = this.slots.get(slotKey(need.groupId, need.scope));
    if (!slot) return;
    // Main asks only after storing a sealed event of the group, which
    // records it as `envelope_stored`: read the record again now, not at the
    // list's next load.
    this.envelopeSeen(need.groupId);
    const now = this.now();
    const highest = slot.entries[0]?.keyNumber ?? 0;
    const wantedKey =
      typeof need.fingerprint === 'string'
        ? wantedKeyId(need.keyNumber, need.fingerprint)
        : null;
    if (need.keyNumber <= highest) {
      // Held here but not in main (it started again): hand it over again.
      const generation = this.generation;
      void this.handOver(slot, () => this.slotCurrent(slot, generation));
      // Nothing more for a number an entry here holds, nor for a key named by
      // fingerprint that a current admin's file here holds. A number below a
      // former admin's kept key that no entry holds (a new key numbered
      // there) is looked for too.
      if (wantedKey !== null) {
        if (heldByCurrentAdmin(slot.entries, wantedKey)) return;
      } else if (slot.entries.some((item) => item.keyNumber === need.keyNumber))
        return;
    }
    if (wantedKey !== null) {
      if (!slot.wantedKeys.has(wantedKey)) {
        slot.wantedKeys.set(wantedKey, now);
        while (slot.wantedKeys.size > GROUP_KEY_WANTED_FINGERPRINTS_MAX) {
          const oldest = slot.wantedKeys.keys().next().value;
          if (oldest === undefined) break;
          slot.wantedKeys.delete(oldest);
        }
      }
    } else {
      if (need.keyNumber > slot.wanted) slot.wanted = need.keyNumber;
      if (slot.wantedSince === 0) slot.wantedSince = now;
    }
    const last = this.keysNeededAt.get(need.groupId);
    if (last !== undefined && now - last < GROUP_KEY_NEEDED_INTERVAL_MS) {
      const delay = last + GROUP_KEY_NEEDED_INTERVAL_MS - now;
      if (
        slot.inFlight === null &&
        (slot.dueAt === null || slot.dueAt > now + delay)
      )
        this.schedule(slot, delay);
      return;
    }
    this.keysNeededAt.set(need.groupId, now);
    void this.run(slot);
  }

  /** Main started again (no keys there): hands over the keys held here. */
  async resendKeys(): Promise<void> {
    if (!this.active()) return;
    const generation = this.generation;
    this.handoverTries = 0;
    const sends: Promise<void>[] = [];
    for (const slot of this.slots.values()) {
      if (slot.entries.length === 0) continue;
      slot.inMain = false;
      sends.push(this.handOver(slot, () => this.slotCurrent(slot, generation)));
    }
    await Promise.all(sends);
  }

  /**
   * Hub locked: stop loading and drop every opened key. Unlocked: load every
   * list again (main dropped its copies too).
   */
  setLocked(locked: boolean) {
    if (this.disposed || locked === this.locked) return;
    this.locked = locked;
    if (locked) {
      this.generation++;
      this.dropKeys();
      // What the last loads found isn't held any more: every list is loading
      // until it is loaded again, so a failed load after the unlock is
      // "couldn't check", never the earlier "covered".
      for (const slot of this.slots.values())
        slot.info = { state: 'loading', marked: slot.info.marked };
      this.publish();
      return;
    }
    for (const slot of this.slots.values()) void this.run(slot);
    this.readRecordIfDue();
  }

  private dropKeys() {
    for (const slot of this.slots.values()) {
      this.stopSlot(slot);
      slot.entries = [];
      slot.inFlight = null;
      slot.again = false;
      slot.inMain = false;
      slot.wanted = 0;
      slot.wantedSince = 0;
      slot.wantedKeys.clear();
      this.clearAwaiting(slot);
      slot.awaitedUpTo = 0;
      slot.awaitLog = [];
    }
    if (this.handoverTimer) clearTimeout(this.handoverTimer);
    this.handoverTimer = null;
    this.handoverTries = 0;
    if (this.markedRetryTimer) clearTimeout(this.markedRetryTimer);
    this.markedRetryTimer = null;
    this.markedRetryDelay = GROUP_KEY_MARKED_RETRY_MS;
    this.envelopeSeenAt.clear();
    this.cache.clear();
    this.keysNeededAt.clear();
    this.noticeReloadAt.clear();
    if (this.deps.account) dropGroupSendingKeys(this.deps.account);
  }

  /** Sign-out or another account: drop everything. */
  dispose() {
    if (this.disposed) return;
    this.generation++;
    this.dropKeys();
    this.slots.clear();
    this.groups.clear();
    this.disposed = true;
  }

  /**
   * Every list's state, and for each group this PC records as encrypting
   * whose lists aren't loaded here (its privacy isn't known yet, or it isn't
   * one of the account's private groups) the record alone, as a `g` state
   * with `recordOnly`: a send in a group of unknown privacy whose sealed
   * events were stored here waits rather than going out plain.
   */
  states(): GroupKeyStates {
    const states: GroupKeyStates = {};
    for (const slot of this.slots.values()) {
      const id = String(slot.groupId);
      const info = slot.markWhenFileFound
        ? { ...slot.info, firstKeyNoticePending: true as const }
        : slot.info;
      states[id] = { ...(states[id] ?? {}), [slot.scope]: info };
    }
    for (const groupId of this.marked ?? []) {
      const id = String(groupId);
      if (states[id]?.g) continue;
      states[id] = {
        ...(states[id] ?? {}),
        g: {
          state: 'loading',
          recordOnly: true,
          marked: true,
          envelopeStored: this.envelopeStoredState(groupId),
        },
      };
    }
    return states;
  }

  private publish() {
    if (this.disposed) return;
    const states = this.states();
    const text = JSON.stringify(states);
    if (text === this.lastPublished) return;
    this.lastPublished = text;
    this.deps.onStates(states);
  }
}

/**
 * The private groups in Core's list of the account's groups
 * (`/groups/member/<address>`, kept by groupId): those with `isOpen: false`.
 */
export function privateGroupIdsFromProperties(properties: unknown): number[] {
  if (!properties || typeof properties !== 'object') return [];
  const ids = new Set<number>();
  for (const [key, value] of Object.entries(
    properties as Record<string, unknown>
  )) {
    if ((value as { isOpen?: unknown } | null)?.isOpen !== false) continue;
    const groupId = Number((value as { groupId?: unknown })?.groupId ?? key);
    if (Number.isSafeInteger(groupId) && groupId > 0) ids.add(groupId);
  }
  return [...ids].sort((a, b) => a - b);
}
