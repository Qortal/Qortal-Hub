/**
 * Reticulum DM conversation keys in the renderer (docs/qchat-encryption.md,
 * "How a Hub gets its keys").
 *
 * - A key is derived in the background code, where the account's private key
 *   is (`deriveReticulumDmKey`), handed to main so it can open the sent copy
 *   and the replies, and cached here per (account, conversation).
 * - Callers get a fresh copy of the key each time; they may zero it.
 * - Every key is dropped and zeroed on lock, sign-out and account switch
 *   (useReticulumDmKeys wires that). Nothing is derived while Hub is locked.
 * - Failures never throw: `{ ok: false, code }`.
 */
import { isHubLocked } from '../../atoms/presence';
import { bytesToBase64 } from '../../../electron/src/reticulum-e2e';
import { reticulumDmConversationIdFor } from './dmConversationId';
import { sendE2eKeysToMain } from './e2eKeysBridge';

export type ReticulumDmKeyErrorCode =
  | 'locked'
  | 'no_account'
  | 'bad_peer_key'
  | 'zero_shared'
  | 'error';

export type ReticulumDmKeyResult =
  | { ok: true; account: string; conversationId: string; key: Uint8Array }
  | { ok: false; code: ReticulumDmKeyErrorCode };

type CachedKey = {
  account: string;
  conversationId: string;
  key: Uint8Array;
  /** Whether main has taken this key (it loses them when it starts again). */
  inMain: boolean;
};

/** A derivation: the cached key, or why there is none. */
type Derived = {
  entry: CachedKey | null;
  code: ReticulumDmKeyErrorCode | null;
};

const failed = (code: ReticulumDmKeyErrorCode): Derived => ({
  entry: null,
  code,
});

/** As many as main keeps (MAX_DM_KEYS in reticulum-chat-e2e-keys.ts). */
const MAX_CACHED_DM_KEYS = 20_000;
/** As many as main takes in one call. */
const MAX_KEYS_PER_HANDOVER = 2_000;
const KEY_PATTERN = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;
const CONVERSATION_ID_PATTERN = /^[0-9a-f]{64}$/;
const BACKGROUND_ERROR_CODES = new Set<ReticulumDmKeyErrorCode>([
  'no_account',
  'bad_peer_key',
  'zero_shared',
  'error',
]);

let generation = 0;
let currentAccount: string | null = null;
const cache = new Map<string, CachedKey>();
const inFlight = new Map<string, Promise<Derived>>();

function cacheKeyOf(account: string, conversationId: string): string {
  return `${account}|${conversationId}`;
}

function keyFromBase64(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || !KEY_PATTERN.test(value)) return null;
  let text: string;
  try {
    text = atob(value);
  } catch {
    return null;
  }
  if (text.length !== 32) return null;
  const bytes = new Uint8Array(32);
  let bits = 0;
  for (let i = 0; i < 32; i += 1) {
    bytes[i] = text.charCodeAt(i);
    bits |= bytes[i];
  }
  return bits === 0 ? null : bytes;
}

/** Why a derivation that started before a drop can't be used. */
function droppedCode(): ReticulumDmKeyErrorCode {
  return isHubLocked() ? 'locked' : 'no_account';
}

function remember(entry: CachedKey): void {
  const id = cacheKeyOf(entry.account, entry.conversationId);
  cache.delete(id);
  while (cache.size >= MAX_CACHED_DM_KEYS) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    cache.get(oldest)?.key.fill(0);
    cache.delete(oldest);
  }
  cache.set(id, entry);
}

/** Hands keys to main: null once it holds them, else why it doesn't. */
async function handToMain(
  entries: CachedKey[]
): Promise<ReticulumDmKeyErrorCode | null> {
  if (entries.length === 0) return null;
  const result = await sendE2eKeysToMain({
    account: entries[0].account,
    dm: entries.map((entry) => ({
      conversationId: entry.conversationId,
      key: bytesToBase64(entry.key),
    })),
  });
  if (!result.ok) return result.error === 'locked' ? 'locked' : 'error';
  for (const entry of entries) entry.inMain = true;
  return null;
}

async function derive(
  account: string,
  peerAddress: string,
  peerPublicKey: string,
  conversationId: string,
  startGeneration: number
): Promise<Derived> {
  let response: unknown;
  try {
    response = await window.sendMessage('deriveReticulumDmKey', {
      peerAddress,
      peerPublicKey,
    });
  } catch {
    return failed('error');
  }
  if (generation !== startGeneration || isHubLocked()) {
    return failed(droppedCode());
  }
  const answer = (response ?? {}) as {
    conversationId?: unknown;
    key?: unknown;
    error?: unknown;
    code?: unknown;
  };
  if (answer.error) {
    return failed(
      BACKGROUND_ERROR_CODES.has(answer.code as ReticulumDmKeyErrorCode)
        ? (answer.code as ReticulumDmKeyErrorCode)
        : 'error'
    );
  }
  // The background derives for whoever is signed in there: another
  // conversation ID means another account.
  if (answer.conversationId !== conversationId) {
    return failed('no_account');
  }
  const key = keyFromBase64(answer.key);
  if (!key) return failed('error');
  const entry: CachedKey = { account, conversationId, key, inMain: false };
  remember(entry);
  const refused = await handToMain([entry]);
  if (generation !== startGeneration || isHubLocked()) {
    return failed(droppedCode());
  }
  return refused ? failed(refused) : { entry, code: null };
}

/**
 * The key of the DM conversation between `account` (the signed-in account)
 * and `peerAddress`, whose public key is `peerPublicKey` (Base58; it must
 * belong to the address). For a self-DM, pass the account's own address and
 * key. Resolves once main holds the key too.
 */
export async function getReticulumDmKey(args: {
  account: string;
  peerAddress: string;
  peerPublicKey: string;
}): Promise<ReticulumDmKeyResult> {
  try {
    if (isHubLocked()) return { ok: false, code: 'locked' };
    const account =
      typeof args?.account === 'string' ? args.account.trim() : '';
    const peerAddress =
      typeof args?.peerAddress === 'string' ? args.peerAddress.trim() : '';
    const peerPublicKey =
      typeof args?.peerPublicKey === 'string' ? args.peerPublicKey.trim() : '';
    if (!account) return { ok: false, code: 'no_account' };
    if (currentAccount !== null && account !== currentAccount) {
      return { ok: false, code: 'no_account' };
    }
    if (!peerAddress || !peerPublicKey) {
      return { ok: false, code: 'bad_peer_key' };
    }
    const startGeneration = generation;
    const conversationId = await reticulumDmConversationIdFor(
      account,
      peerAddress
    );
    if (generation !== startGeneration || isHubLocked()) {
      return { ok: false, code: droppedCode() };
    }
    if (!CONVERSATION_ID_PATTERN.test(conversationId)) {
      return { ok: false, code: 'error' };
    }
    const id = cacheKeyOf(account, conversationId);
    let outcome: Derived;
    const cached = cache.get(id);
    if (cached) {
      if (!cached.inMain) {
        const refused = await handToMain([cached]);
        if (generation !== startGeneration || isHubLocked()) {
          return { ok: false, code: droppedCode() };
        }
        if (refused) return { ok: false, code: refused };
      }
      outcome = { entry: cached, code: null };
    } else {
      const flightId = `${id}|${peerPublicKey}`;
      let pending = inFlight.get(flightId);
      if (!pending) {
        pending = derive(
          account,
          peerAddress,
          peerPublicKey,
          conversationId,
          startGeneration
        );
        inFlight.set(flightId, pending);
        const settled = pending;
        void settled.finally(() => {
          if (inFlight.get(flightId) === settled) inFlight.delete(flightId);
        });
      }
      outcome = await pending;
    }
    if (!outcome.entry) return { ok: false, code: outcome.code ?? 'error' };
    if (generation !== startGeneration || isHubLocked()) {
      return { ok: false, code: droppedCode() };
    }
    return {
      ok: true,
      account,
      conversationId,
      key: outcome.entry.key.slice(),
    };
  } catch {
    return { ok: false, code: 'error' };
  }
}

/** Zeroes and forgets every DM key; work still running is discarded. */
export function dropReticulumDmKeys(): void {
  generation += 1;
  for (const entry of cache.values()) entry.key.fill(0);
  cache.clear();
  inFlight.clear();
}

/**
 * The signed-in account (null when signed out). Another account than before
 * drops every key; keys are then derived only for this one.
 */
export function setReticulumDmKeyAccount(account: string | null): void {
  const next =
    typeof account === 'string' && account.trim() ? account.trim() : null;
  if (next === currentAccount) return;
  dropReticulumDmKeys();
  currentAccount = next;
}

/** Whether a key for this conversation is cached here. */
export function hasReticulumDmKey(
  account: string,
  conversationId: string
): boolean {
  return cache.has(cacheKeyOf(account, conversationId));
}

/** Main started again and holds no keys: every key must be handed over. */
export function markReticulumDmKeysNotInMain(): void {
  for (const entry of cache.values()) entry.inMain = false;
}

/**
 * Hands main the cached keys of `account` it doesn't hold yet. Resolves how
 * many are still waiting.
 */
export async function resendReticulumDmKeysToMain(
  account: string
): Promise<number> {
  if (isHubLocked()) return countWaiting(account);
  const startGeneration = generation;
  const waiting = [...cache.values()].filter(
    (entry) => entry.account === account && !entry.inMain
  );
  for (let i = 0; i < waiting.length; i += MAX_KEYS_PER_HANDOVER) {
    const refused = await handToMain(
      waiting.slice(i, i + MAX_KEYS_PER_HANDOVER)
    );
    if (refused || generation !== startGeneration) break;
  }
  return countWaiting(account);
}

function countWaiting(account: string): number {
  let count = 0;
  for (const entry of cache.values()) {
    if (entry.account === account && !entry.inMain) count += 1;
  }
  return count;
}
