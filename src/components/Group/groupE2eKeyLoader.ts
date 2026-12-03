import {
  bytesToBase64,
  groupKeyFromEntry,
} from '../../../electron/src/reticulum-e2e';
import type {
  E2eGroupKeyForMain,
  E2eKeysNeeded,
  E2eMarkedGroupsResult,
} from '../../lib/reticulum/e2eKeysBridge';
import type {
  GroupKeyFileCache,
  GroupKeyUnionResult,
  LoadGroupKeyUnionOptions,
} from './groupKeyUnionLoader';
import {
  hasEntryWithRecipients,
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
 * account or couldn't be checked; when a validated key notice comes; and when
 * main stores a message naming a key number above the highest it holds (at
 * most once per group every 3 minutes, then every 2 minutes until it is
 * held). A few loads run at a time. While Hub is locked it loads nothing and
 * keeps no opened key.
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
  newestPublishedAt?: number;
  publisher?: string;
  memberCount?: number;
  recipients?: string[];
  /** Whether this PC records the group as encrypting (null: unknown). */
  marked: boolean | null;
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
/** Main keeps at most this many keys per list: the highest. */
export const GROUP_KEY_MAX_PER_LIST = 1_024;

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
  info: GroupKeyStateInfo;
};

const slotKey = (groupId: number, scope: GroupKeyScope) =>
  `${groupId}:${scope}`;

/**
 * Main's form of the keys: canonical base64, the entry's nonce kept. Only the
 * highest keys main keeps, so one list always fits one call.
 */
export function groupKeysForMain(
  groupId: number,
  scope: GroupKeyScope,
  entries: GroupKeyUnionEntry[]
): E2eGroupKeyForMain[] {
  const out: E2eGroupKeyForMain[] = [];
  for (const item of entries) {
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
  private groups = new Map<number, GroupKeyLoaderGroup>();
  private marked: Set<number> | null = null;
  private markedRead: Promise<boolean> | null = null;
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
        slot.entries = [];
        this.slots.delete(key);
      }
    }
    for (const group of next.values()) {
      this.ensureSlot(group.groupId, 'g');
      if (group.isAdmin) this.ensureSlot(group.groupId, 'a');
    }
    this.publish();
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
      info: { state: 'loading', marked: this.markedState(groupId) },
    };
    this.slots.set(key, slot);
    if (this.active()) void this.run(slot);
  }

  private markedState(groupId: number): boolean | null {
    return this.marked ? this.marked.has(groupId) : null;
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
   * and key notices load it sooner). 2 minutes while a group that encrypts (or
   * may: its record couldn't be read) lacks its key or couldn't be checked,
   * and while main waits for a key number this list doesn't hold.
   */
  private nextDelay(slot: Slot) {
    const info = slot.info;
    const settled = info.state === 'covered' || info.state === 'no_key';
    if (slot.wanted === 0 && (settled || info.marked === false)) {
      const random = (this.deps.random ?? Math.random)();
      return (
        GROUP_KEY_RELOAD_MIN_MS +
        Math.floor(random * GROUP_KEY_RELOAD_JITTER_MS)
      );
    }
    return GROUP_KEY_RETRY_MS;
  }

  /**
   * Reads which groups this PC records as encrypting. Answers whether the
   * read succeeded; one read at a time, shared by every list that asks.
   */
  private refreshMarked(): Promise<boolean> {
    if (this.markedRead) return this.markedRead;
    const read = (async () => {
      const result = await this.deps.getMarked().catch(() => null);
      if (result && result.ok === true) {
        const merged = new Set<number>(
          (result as { groupIds: number[] }).groupIds
        );
        // A mark made here stays known even if the read raced it.
        for (const id of this.marked ?? []) merged.add(id);
        this.marked = merged;
        return true;
      }
      return false;
    })();
    this.markedRead = read;
    void read.finally(() => {
      if (this.markedRead === read) this.markedRead = null;
    });
    return read;
  }

  private stateFrom(
    result: GroupKeyUnionResult,
    previous: GroupKeyStateInfo,
    marked: boolean | null
  ): GroupKeyStateInfo {
    const details = {
      ...(result.entries[0] ? { keyNumber: result.entries[0].keyNumber } : {}),
      ...(result.newestPublishedAt !== undefined
        ? { newestPublishedAt: result.newestPublishedAt }
        : {}),
      ...(result.publisher ? { publisher: result.publisher } : {}),
      ...(result.memberCount !== undefined
        ? { memberCount: result.memberCount }
        : {}),
      ...(result.recipients ? { recipients: result.recipients } : {}),
      marked,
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
        const newerFile =
          result.newestPublishedAt !== undefined &&
          result.newestPublishedAt > (previous.newestPublishedAt ?? 0);
        if (
          !newerFile &&
          (previous.state === 'covered' || previous.state === 'not_covered')
        )
          return { ...previous, marked };
        return { state: 'error', errorReason: 'network', ...details };
      }
    }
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
      if (this.marked === null) await this.refreshMarked();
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

      if (result.entries.length > 0) {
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
      slot.info = this.stateFrom(result, slot.info, marked);
      const held = slot.entries[0]?.keyNumber ?? 0;
      if (
        slot.wanted > 0 &&
        (held >= slot.wanted ||
          this.now() - slot.wantedSince >= GROUP_KEY_NEEDED_RETRY_LIMIT_MS)
      ) {
        slot.wanted = 0;
        slot.wantedSince = 0;
      }
      this.publish();
    } finally {
      if (slot.inFlight === token) slot.inFlight = null;
      if (isCurrent() && slot.inFlight === null) {
        if (slot.again) void this.run(slot);
        else this.schedule(slot, this.nextDelay(slot));
      }
    }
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
      if (slot.groupId === groupId) slot.info = { ...slot.info, marked: true };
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
   * A validated key notice for a group: the group encrypts from now on, and
   * its keys are loaded again.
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
   * Main stored a message naming a key number above the highest it holds.
   * Loads that list again, at most once per group every 3 minutes (a request
   * inside that window waits for its end), and the admin key only for an
   * admin. Until the key is held, the list is looked for every 2 minutes.
   */
  keysNeeded(need: E2eKeysNeeded) {
    if (!this.active()) return;
    const group = this.groups.get(need?.groupId);
    if (!group) return;
    if (need.scope === 'a' && !group.isAdmin) return;
    const slot = this.slots.get(slotKey(need.groupId, need.scope));
    if (!slot) return;
    const now = this.now();
    const highest = slot.entries[0]?.keyNumber ?? 0;
    if (need.keyNumber <= highest) {
      // Held here but not in main (it started again): hand it over again.
      const generation = this.generation;
      void this.handOver(slot, () => this.slotCurrent(slot, generation));
      return;
    }
    if (need.keyNumber > slot.wanted) slot.wanted = need.keyNumber;
    if (slot.wantedSince === 0) slot.wantedSince = now;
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
    }
    if (this.handoverTimer) clearTimeout(this.handoverTimer);
    this.handoverTimer = null;
    this.handoverTries = 0;
    this.cache.clear();
    this.keysNeededAt.clear();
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

  states(): GroupKeyStates {
    const states: GroupKeyStates = {};
    for (const slot of this.slots.values()) {
      const id = String(slot.groupId);
      states[id] = { ...(states[id] ?? {}), [slot.scope]: slot.info };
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
