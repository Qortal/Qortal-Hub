/**
 * Shared mock factories and helpers for tests that import from get.ts.
 *
 * vi.mock() calls are hoisted before imports, so factories cannot be imported
 * the usual way. Use async dynamic imports inside each factory instead:
 *
 *   vi.mock('../../background/background', async () =>
 *     (await import('./common')).backgroundFactory()
 *   );
 *
 * The factory is evaluated lazily (when the mocked module is first resolved),
 * so the dynamic import is always available by then.
 */

import { vi } from 'vitest';

// ── Module mock factories ────────────────────────────────────────────────────

export const qortalRequestsFactory = () => ({
  isRunningGateway: vi.fn(),
  getPermission: vi.fn(),
  getNotificationPermissionKey: vi.fn(
    (appName: unknown) =>
      `qAPPNotification-Q-test-address:${String(appName ?? '')
        .trim()
        .toLowerCase()}`
  ),
  setPermission: vi.fn(),
  setSessionPermissions: vi.fn(),
  hasSessionPermission: vi.fn(),
  isSessionPermissionTakenBack: vi.fn(() => false),
  VALID_SESSION_PERMISSIONS: [],
  AUTO_GRANTED_PERMISSIONS_ON_AUTH: [],
});

export const backgroundFactory = () => ({
  banFromGroup: vi.fn(),
  buyName: vi.fn(),
  cancelBan: vi.fn(),
  cancelInvitationToGroup: vi.fn(),
  cancelSellName: vi.fn(),
  createBuyOrderTx: vi.fn(),
  createEndpoint: vi.fn(),
  createGroup: vi.fn(),
  gateways: [],
  getApiKeyFromStorage: vi.fn(),
  getAssetBalanceInfo: vi.fn(),
  getAssetInfo: vi.fn(),
  getBalanceInfo: vi.fn(),
  getBaseApi: vi.fn(),
  getFee: vi.fn(),
  getKeyPair: vi.fn(),
  getLastRef: vi.fn(),
  getNameInfoForOthers: vi.fn(),
  getNameOrAddress: vi.fn(),
  getNameOwner: vi.fn(),
  getPublicKey: vi.fn(),
  getSaveWallet: vi.fn(),
  groupSecretkeys: vi.fn(),
  inviteToGroup: vi.fn(),
  joinGroup: vi.fn(),
  kickFromGroup: vi.fn(),
  leaveGroup: vi.fn(),
  makeAdmin: vi.fn(),
  parseErrorResponse: vi.fn(),
  performPowTask: vi.fn(),
  processTransactionVersion2: vi.fn(),
  registerName: vi.fn(),
  removeAdmin: vi.fn(),
  resolveRecipient: vi.fn(),
  sellName: vi.fn(),
  sendChatGroup: vi.fn(),
  sendChatNotification: vi.fn(),
  sendCoin: vi.fn(),
  sendQortFee: vi.fn(),
  signChatFunc: vi.fn(),
  transferAsset: vi.fn(),
  updateGroup: vi.fn(),
  updateName: vi.fn(),
});

export const encryptionFactory = () => ({
  assertSignedInGroupAdmin: vi.fn(),
  encryptAndPublishSymmetricKeyGroupChat: vi.fn(),
  getAllUserNames: vi.fn(),
  getNameInfo: vi.fn(),
  uint8ArrayToObject: vi.fn(),
});

export const adminSpaceFactory = () => ({
  getPublishesFromAdminsAdminSpace: vi.fn(),
});

export const messageDisplayFactory = () => ({
  extractComponents: vi.fn(),
});

export const groupFactory = () => ({
  decryptResource: vi.fn(),
  getGroupAdmins: vi.fn(),
  getPublishesFromAdmins: vi.fn(),
  validateSecretKey: vi.fn(),
});

export const groupEncryptionFactory = () => ({
  base64ToUint8Array: vi.fn(),
  createSymmetricKeyAndNonce: vi.fn(),
  decryptDeprecatedSingle: vi.fn(),
  decryptGroupDataQortalRequest: vi.fn(),
  decryptGroupEncryptionWithSharingKey: vi.fn(),
  decryptSingle: vi.fn(),
  decryptSingleWithEntries: vi.fn(),
  decryptSingleWithEntriesAsync: vi.fn(),
  encryptDataGroup: vi.fn(),
  encryptSingle: vi.fn(),
  hasPrivateString: vi.fn(),
  objectToBase64: vi.fn(),
  uint8ArrayStartsWith: vi.fn(),
  uint8ArrayToBase64: vi.fn(),
});

export const publishFactory = () => ({ publishData: vi.fn() });

export const tradeBotCreateFactory = () => ({ default: vi.fn() });
export const tradeBotDeleteFactory = () => ({ default: vi.fn() });
export const signTradeBotFactory = () => ({ default: vi.fn() });
export const transactionsFactory = () => ({ createTransaction: vi.fn() });
export const eventsFactory = () => ({ executeEvent: vi.fn() });
export const fileReadingFactory = () => ({ fileToBase64: vi.fn() });
export const mimeTypesFactory = () => ({ mimeToExtensionMap: {} });

/**
 * Queue factory.
 * enqueue(fn) calls fn() so that callbacks inside the tested function
 * (e.g. the AT-address fetch in createBuyOrder) actually execute.
 * Functions that never call enqueue are unaffected by this behaviour.
 */
export const queueFactory = () => ({
  RequestQueueWithPromise: vi.fn().mockImplementation(function () {
    return { enqueue: vi.fn((fn: () => Promise<unknown>) => fn()) };
  }),
});

export const utilsFactory = () => ({ default: { some: vi.fn() } });
export const shortUidFactory = () => ({
  default: vi.fn().mockImplementation(function () {
    return { rnd: vi.fn(() => 'abc123') };
  }),
});
export const decodeFactory = () => ({
  isValidBase64WithDecode: vi.fn(),
  validateAesCtrIvAndKey: vi.fn(),
});
export const i18nFactory = () => ({
  default: { t: vi.fn((key: string) => key) },
});
export const aesFactory = () => ({ default: {} });
export const base58Factory = () => ({ default: {} });
export const ed2curveFactory = () => ({ default: {} });
export const naclFactory = () => ({ default: {} });
export const asmcryptoFactory = () => ({ Sha256: {} });
export const messageListenerFactory = () => ({
  showSaveFilePicker: vi.fn(),
  listOfAllQortalRequests: [],
  UIQortalRequests: [],
});

// ── Shared test helpers ──────────────────────────────────────────────────────

/**
 * Intercepts the outgoing QORTAL_REQUEST_PERMISSION postMessage from
 * getUserPermission() and immediately replies so the Promise resolves without
 * a real UI dialog.  get.ts attaches its own handleMessage listener at module
 * load time, so posting QORTAL_REQUEST_PERMISSION_RESPONSE back to window is
 * enough to resolve the getUserPermission() promise.
 *
 * Returns a list that receives the payload the dialog would have shown.
 */
export function simulatePermission(accepted: boolean): Record<string, any>[] {
  const payloads: Record<string, any>[] = [];
  window.addEventListener(
    'message',
    (event: MessageEvent) => {
      if (event.data?.action === 'QORTAL_REQUEST_PERMISSION') {
        payloads.push(event.data.payload);
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              action: 'QORTAL_REQUEST_PERMISSION_RESPONSE',
              requestId: event.data.requestId,
              result: { accepted },
            },
            origin: window.location.origin,
            source: window,
          })
        );
      }
    },
    { once: true }
  );
  return payloads;
}
