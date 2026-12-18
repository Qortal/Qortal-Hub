import {
  gateways,
  getApiKeyFromStorage,
  getNameInfoForOthers,
  getNameOwner,
} from '../background/background.ts';
import { listOfAllQortalRequests } from '../hooks/useQortalMessageListener.tsx';
import { isQAppFileReference } from './qapp-file-reference';
import { isPdfReaderPayload } from './pdf-reader';
import {
  addForeignServer,
  addGroupAdminRequest,
  addListItems,
  adminAction,
  banFromGroupRequest,
  cancelGroupBanRequest,
  cancelGroupInviteRequest,
  cancelSellOrder,
  createAndCopyEmbedLink,
  createBuyOrder,
  createGroupRequest,
  createPoll,
  createSellOrder,
  decryptAESGCMRequest,
  decryptDataForQapp,
  decryptDataWithSharingKey,
  decryptQortalGroupData,
  deleteHostedData,
  deleteListItems,
  deployAt,
  encryptData,
  encryptDataWithSharingKey,
  encryptQortalGroupData,
  getCrossChainServerInfo,
  getDaySummary,
  startCrossChainServer,
  getNodeInfo,
  getNodeStatus,
  getForeignFee,
  getHostedData,
  getListItems,
  getServerConnectionHistory,
  getTxActivitySummary,
  getUserAccount,
  getUserWallet,
  getUserWalletInfo,
  getUserWalletTransactions,
  getWalletBalance,
  getWhichUI,
  inviteToGroupRequest,
  joinGroup,
  kickFromGroupRequest,
  leaveGroupRequest,
  lockTab,
  openNewTab,
  openUserLookup,
  publishMultipleQDNResources,
  publishQDNResource,
  registerNameRequest,
  removeForeignServer,
  removeGroupAdminRequest,
  sendChatMessage,
  sendCoin,
  setCurrentForeignServer,
  sessionPermissions,
  signTransaction,
  unlockTab,
  updateForeignFee,
  updateNameRequest,
  voteOnPoll,
  getArrrSyncStatus,
  updateGroupRequest,
  buyNameRequest,
  sellNameRequest,
  cancelSellNameRequest,
  signForeignFees,
  signQappIdentityProof,
  multiPaymentWithPrivateData,
  transferAssetRequest,
  reEncryptQortalKeys,
  playEncryptedMedia,
  cleanupEncryptedMedia,
  cleanupEncryptedMediaByTabId,
  addNotificationSubscriptions,
  getNotificationPermission,
  getNotificationSubscriptions,
  markNotificationSeenInApp,
  notificationHasPermission,
  removeNotificationSubscriptions,
  clearRnsDestinationPermissionsByTabId,
} from './get.ts';
import { serializeQortalRequestError } from './qortal-request-errors.ts';
import { refuseWhileHubLocked } from './hubLocked';
import { triggerMemberGroupsFetch } from '../subscriptions/useInitializeMySubscriptions.ts';
import { getData, storeData } from '../utils/chromeStorage.ts';
import { executeEvent } from '../utils/events.ts';
import { nameForApp } from '../utils/chosenName';

function getLocalStorage(key) {
  return getData(key).catch((error) => {
    console.error('Error retrieving data:', error);
    throw error;
  });
}

// Promisify setting data in localStorage
function setLocalStorage(key, data) {
  return storeData(key, data).catch((error) => {
    console.error('Error saving data:', error);
    throw error;
  });
}

export const isRunningGateway = async () => {
  let isGateway = true;
  const apiKey = await getApiKeyFromStorage();
  if (
    apiKey &&
    apiKey?.url &&
    !gateways.some((gateway) => apiKey?.url?.includes(gateway))
  ) {
    isGateway = false;
  }

  return isGateway;
};

const getAppStorage = () =>
  typeof window !== 'undefined' &&
  (
    window as {
      appStorage?: {
        get: (k: string) => Promise<unknown>;
        set: (k: string, v: unknown) => Promise<void>;
      };
    }
  ).appStorage;

const NOTIFICATION_PERMISSION_PREFIX = 'qAPPNotification-';
const NOTIFICATION_PERMISSION_SEPARATOR = ':';
const NOTIFICATION_PERMISSION_NO_ADDRESS = '__no_current_address__';

function normalizeNotificationPermissionAppName(appName: unknown): string {
  return String(appName ?? '')
    .trim()
    .toLowerCase();
}

/** The account signed in to Hub, or null. */
function getSignedInAddress(): string | null {
  if (typeof window === 'undefined') return null;
  const w = window as Window & { __qortalCurrentAddress?: string | null };
  return w.__qortalCurrentAddress || null;
}

function getCurrentAddress(): string {
  if (typeof window === 'undefined') return NOTIFICATION_PERMISSION_NO_ADDRESS;
  const w = window as Window & { __qortalCurrentAddress?: string | null };
  return String(w.__qortalCurrentAddress || NOTIFICATION_PERMISSION_NO_ADDRESS);
}

function normalizeNotificationPermissionAddress(address: unknown): string {
  return (
    String(address || NOTIFICATION_PERMISSION_NO_ADDRESS).trim() ||
    NOTIFICATION_PERMISSION_NO_ADDRESS
  );
}

function buildNotificationPermissionKey(
  address: unknown,
  appName: unknown
): string {
  return `${NOTIFICATION_PERMISSION_PREFIX}${normalizeNotificationPermissionAddress(
    address
  )}${NOTIFICATION_PERMISSION_SEPARATOR}${normalizeNotificationPermissionAppName(
    appName
  )}`;
}

function parseNotificationPermissionKey(
  key: unknown
): { address: string; appName: string } | null {
  if (!isNotificationPermissionKey(key)) return null;
  const body = key.slice(NOTIFICATION_PERMISSION_PREFIX.length);
  const separatorIndex = body.indexOf(NOTIFICATION_PERMISSION_SEPARATOR);
  if (separatorIndex <= 0) return null;
  const address = normalizeNotificationPermissionAddress(
    body.slice(0, separatorIndex)
  );
  const appName = normalizeNotificationPermissionAppName(
    body.slice(separatorIndex + 1)
  );
  if (!address || !appName) return null;
  return { address, appName };
}

export function getNotificationPermissionKey(
  appName: unknown,
  address: unknown = getCurrentAddress()
): string {
  return buildNotificationPermissionKey(address, appName);
}

function isNotificationPermissionKey(key: unknown): key is string {
  return (
    typeof key === 'string' && key.startsWith(NOTIFICATION_PERMISSION_PREFIX)
  );
}

function normalizePermissionKey(key: unknown): string {
  if (!isNotificationPermissionKey(key)) return String(key ?? '');
  const parsed = parseNotificationPermissionKey(key);
  if (parsed) {
    return buildNotificationPermissionKey(parsed.address, parsed.appName);
  }
  return getNotificationPermissionKey(
    key.slice(NOTIFICATION_PERMISSION_PREFIX.length)
  );
}

function migrateNotificationPermissionKeys(
  permissions: Record<string, unknown>,
  normalizedKey: string
): Record<string, unknown> {
  if (!isNotificationPermissionKey(normalizedKey)) return permissions;
  const normalized = parseNotificationPermissionKey(normalizedKey);
  if (!normalized) return permissions;
  const next = { ...permissions };
  for (const key of Object.keys(next)) {
    const parsed = parseNotificationPermissionKey(key);
    if (!parsed) continue;
    if (
      parsed.address === normalized.address &&
      parsed.appName === normalized.appName &&
      key !== normalizedKey
    ) {
      delete next[key];
    }
  }
  return next;
}

function toPermissionRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// Every choice in the record but the notification ones (the "always allow"
// boxes) belongs to the account that made it: one made while an account is
// signed in never counts for another account on this Hub.
const ACCOUNT_PERMISSION_PREFIX = 'account:';

/** The key a choice is kept under, or null when no account is signed in. */
function storedPermissionKey(key: unknown): string | null {
  if (isNotificationPermissionKey(key)) return normalizePermissionKey(key);
  const address = getCurrentAddress();
  if (address === NOTIFICATION_PERMISSION_NO_ADDRESS) return null;
  return `${ACCOUNT_PERMISSION_PREFIX}${address}:${String(key ?? '')}`;
}

/** Choices made before they were kept per account no longer count. */
function withoutSharedChoices(
  permissions: Record<string, unknown>
): Record<string, unknown> {
  const next = { ...permissions };
  for (const key of Object.keys(next)) {
    const kept =
      key.startsWith(ACCOUNT_PERMISSION_PREFIX) ||
      isNotificationPermissionKey(key);
    if (!kept) delete next[key];
  }
  return next;
}

// One choice is saved at a time: each save reads the record the one before
// it wrote, so two saved at once (two boxes turned off quickly) can't undo
// each other.
let permissionSaves: Promise<void> = Promise.resolve();

export function setPermission(key, value): Promise<void> {
  // The key names the account signed in when the choice is made, not when
  // its turn to be saved comes.
  const normalizedKey = storedPermissionKey(key);
  if (!normalizedKey) return Promise.resolve();
  const saved = permissionSaves.then(() =>
    savePermission(normalizedKey, value)
  );
  permissionSaves = saved;
  return saved;
}

async function savePermission(normalizedKey: string, value: unknown) {
  try {
    const appStorage = getAppStorage();
    if (appStorage) {
      const rawPermissions = toPermissionRecord(
        await appStorage.get('qortalRequestPermissions')
      );
      const qortalRequestPermissions = migrateNotificationPermissionKeys(
        withoutSharedChoices(rawPermissions),
        normalizedKey
      );
      qortalRequestPermissions[normalizedKey] = value;
      await appStorage.set(
        'qortalRequestPermissions',
        qortalRequestPermissions
      );
      executeEvent('notification-permission-updated', {
        key: normalizedKey,
        value,
      });
      return;
    }
    const rawPermissions = toPermissionRecord(
      await getLocalStorage('qortalRequestPermissions')
    );
    const qortalRequestPermissions = migrateNotificationPermissionKeys(
      withoutSharedChoices(rawPermissions),
      normalizedKey
    );
    qortalRequestPermissions[normalizedKey] = value;
    await setLocalStorage('qortalRequestPermissions', qortalRequestPermissions);
    executeEvent('notification-permission-updated', {
      key: normalizedKey,
      value,
    });
  } catch (error) {
    console.error('Error setting permission:', error);
  }
}

export async function getPermission(key) {
  try {
    const normalizedKey = storedPermissionKey(key);
    if (!normalizedKey) return null;
    const appStorage = getAppStorage();
    if (appStorage) {
      const qortalRequestPermissions = toPermissionRecord(
        await appStorage.get('qortalRequestPermissions')
      );
      return qortalRequestPermissions[normalizedKey] ?? null;
    }
    const qortalRequestPermissions = toPermissionRecord(
      await getLocalStorage('qortalRequestPermissions')
    );
    return qortalRequestPermissions[normalizedKey] ?? null;
  } catch (error) {
    console.error('Error getting permission:', error);
    return null;
  }
}

/** Returns the full permissions object (for listing apps with notification permission). */
export async function getQortalRequestPermissions() {
  try {
    const appStorage = getAppStorage();
    if (appStorage) {
      return (await appStorage.get('qortalRequestPermissions')) || {};
    }
    return (await getLocalStorage('qortalRequestPermissions')) || {};
  } catch (error) {
    console.error('Error getting permissions:', error);
    return {};
  }
}

/** App names that have qAPPNotification-<address>:<appName> === true for the current address. */
export async function getAppsWithNotificationPermission(
  address: unknown = getCurrentAddress()
) {
  const perms = await getQortalRequestPermissions();
  const currentAddress = normalizeNotificationPermissionAddress(address);
  const apps = [];
  for (const key of Object.keys(perms)) {
    const parsed = parseNotificationPermissionKey(key);
    if (
      parsed?.address === currentAddress &&
      parsed.appName &&
      perms[key] === true
    ) {
      apps.push(parsed.appName);
    }
  }
  return apps;
}

/**
 * The choices stored for one account ("always allow" boxes), by the key their
 * callers use, for listing them and turning them off.
 */
export async function accountChoices(
  address: string
): Promise<{ key: string; value: unknown }[]> {
  if (!address) return [];
  const prefix = `${ACCOUNT_PERMISSION_PREFIX}${address}:`;
  const permissions = toPermissionRecord(await getQortalRequestPermissions());
  return Object.keys(permissions)
    .filter((key) => key.startsWith(prefix))
    .map((key) => ({ key: key.slice(prefix.length), value: permissions[key] }));
}

/**
 * Turns one of an account's stored choices off. Choices are stored under the
 * account signed in, so only while that is `address`. True when done.
 */
export async function turnOffAccountChoice(
  address: string,
  key: string
): Promise<boolean> {
  if (!address || getCurrentAddress() !== address) return false;
  await setPermission(key, false);
  return true;
}

/**
 * Turns one of an account's stored choices back on, as ticking its box in the
 * approval window does. Only while that account is signed in. True when done.
 */
export async function turnOnAccountChoice(
  address: string,
  key: string
): Promise<boolean> {
  if (!address || getCurrentAddress() !== address) return false;
  await setPermission(key, true);
  return true;
}

/**
 * Turns the app's notifications off for the account, as the notification
 * settings do: its rules leave the websocket at the reconnect. Only while
 * that account is signed in. True when done.
 */
export async function turnOffNotifications(
  address: string,
  appName: string
): Promise<boolean> {
  if (!address || !appName || getCurrentAddress() !== address) return false;
  await setPermission(getNotificationPermissionKey(appName, address), false);
  executeEvent('notifications-websocket-reconnect', undefined);
  return true;
}

/**
 * The account's answer about the app's notifications: allowed (`on`), turned
 * off or declined (`off`), or never given (`none`).
 */
export async function notificationsChoice(
  address: string,
  appName: string
): Promise<'on' | 'off' | 'none'> {
  if (!address || !appName) return 'none';
  const value = await getPermission(
    getNotificationPermissionKey(appName, address)
  );
  if (value === true) return 'on';
  return value === false ? 'off' : 'none';
}

/**
 * Turns the app's notifications back on for the account, as allowing them in
 * the prompt does: its rules join the websocket at the reconnect. Only while
 * that account is signed in. True when done.
 */
export async function turnOnNotifications(
  address: string,
  appName: string
): Promise<boolean> {
  if (!address || !appName || getCurrentAddress() !== address) return false;
  await setPermission(getNotificationPermissionKey(appName, address), true);
  executeEvent('notifications-websocket-reconnect', undefined);
  return true;
}

const QORTAL_NOTIFICATION_OS_PUSH_DISABLED_KEY =
  'qortalNotificationOsPushDisabled';

/** Map of appName -> true if OS push is disabled for that app. */
export async function getNotificationOsPushDisabledMap() {
  try {
    const appStorage = getAppStorage();
    if (appStorage) {
      const map =
        (await appStorage.get(QORTAL_NOTIFICATION_OS_PUSH_DISABLED_KEY)) || {};
      return typeof map === 'object' && !Array.isArray(map) ? map : {};
    }
    const raw = await getData(QORTAL_NOTIFICATION_OS_PUSH_DISABLED_KEY);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

export async function getNotificationOsPushDisabled(appName) {
  const map = await getNotificationOsPushDisabledMap();
  return map[appName] === true;
}

export async function setNotificationOsPushDisabled(appName, disabled) {
  try {
    const map = await getNotificationOsPushDisabledMap();
    map[appName] = !!disabled;
    const appStorage = getAppStorage();
    if (appStorage) {
      await appStorage.set(QORTAL_NOTIFICATION_OS_PUSH_DISABLED_KEY, map);
      return;
    }
    await storeData(QORTAL_NOTIFICATION_OS_PUSH_DISABLED_KEY, map);
  } catch (error) {
    console.error('Error setting notification OS push disabled:', error);
  }
}

// In-memory storage for session permissions
const sessionPermissionsStore = new Map<
  string,
  {
    permissions: string[];
    timestamp: number;
  }
>();

function getSessionPermissionKey(tabId, qapName) {
  return `${tabId}-${qapName}`;
}

function getAddressScopedSessionPermissionKey(tabId, qapName) {
  return `${tabId}-${getCurrentAddress()}-${qapName}`;
}

// What the user took back from a tab in the budget panel, until the tab
// closes: the panel offers it again, and a sign-in doesn't hand it back.
// Kept under the same keys as the permissions themselves.
const takenBackSessionPermissions = new Map<string, Set<string>>();

function takenBackKey(tabId, qapName, permission) {
  return permission === 'NOTIFICATION_PERMISSION'
    ? getAddressScopedSessionPermissionKey(tabId, qapName)
    : getSessionPermissionKey(tabId, qapName);
}

/** What the user took back from the tab and hasn't allowed again. */
export function getTakenBackSessionPermissions(tabId, qapName): string[] {
  return [
    ...new Set([
      ...(takenBackSessionPermissions.get(
        getSessionPermissionKey(tabId, qapName)
      ) ?? []),
      ...(takenBackSessionPermissions.get(
        getAddressScopedSessionPermissionKey(tabId, qapName)
      ) ?? []),
    ]),
  ];
}

export function isSessionPermissionTakenBack(tabId, qapName, permission) {
  return !!takenBackSessionPermissions
    .get(takenBackKey(tabId, qapName, permission))
    ?.has(permission);
}

function forgetTakenBack(tabId, qapName, permission) {
  const key = takenBackKey(tabId, qapName, permission);
  const taken = takenBackSessionPermissions.get(key);
  if (!taken?.delete(permission)) return;
  if (!taken.size) takenBackSessionPermissions.delete(key);
}

const sessionPermissionListeners = new Set<() => void>();

/** Calls `listener` whenever a tab's session permissions change. */
export function subscribeSessionPermissions(listener: () => void) {
  sessionPermissionListeners.add(listener);
  return () => {
    sessionPermissionListeners.delete(listener);
  };
}

function sessionPermissionsChanged() {
  for (const listener of [...sessionPermissionListeners]) {
    try {
      listener();
    } catch (error) {
      console.error('Error in a session permissions listener:', error);
    }
  }
}

/**
 * Takes one permission out of a tab's session: the next such request asks.
 * The private data channel takes the tab's approved Reticulum destinations
 * with it, as reaching one of them would give it back without asking.
 *
 * `takeBack`: the user took this one back in the panel. It is remembered
 * until the tab closes, so the panel can offer it again and a sign-in doesn't
 * hand it back.
 */
export function revokeSessionPermission(
  tabId,
  qapName,
  permission,
  { takeBack = false }: { takeBack?: boolean } = {}
) {
  if (permission === 'PRIVATE_DATA_CHANNEL') {
    clearRnsDestinationPermissionsByTabId(tabId);
  }
  for (const key of [
    getSessionPermissionKey(tabId, qapName),
    getAddressScopedSessionPermissionKey(tabId, qapName),
  ]) {
    const entry = sessionPermissionsStore.get(key);
    if (!entry) continue;
    const permissions = entry.permissions.filter((p) => p !== permission);
    if (permissions.length) {
      sessionPermissionsStore.set(key, { ...entry, permissions });
    } else {
      sessionPermissionsStore.delete(key);
    }
  }
  if (takeBack) {
    const key = takenBackKey(tabId, qapName, permission);
    const taken = takenBackSessionPermissions.get(key) ?? new Set<string>();
    taken.add(permission);
    takenBackSessionPermissions.set(key, taken);
  }
  sessionPermissionsChanged();
}

// Valid permissions that can be granted in a session
export const VALID_SESSION_PERMISSIONS = [
  'JOIN_GROUP',
  'GET_USER_WALLET',
  'GET_WALLET_BALANCE',
  'GET_USER_WALLET_TRANSACTIONS',
  'GET_USER_WALLET_INFO',
  'UPDATE_FOREIGN_FEE',
  'GET_SERVER_CONNECTION_HISTORY',
  'SET_CURRENT_FOREIGN_SERVER',
  'ADD_FOREIGN_SERVER',
  'REMOVE_FOREIGN_SERVER',
  'LOCK_TAB',
  'INVITE_TO_GROUP',
  'KICK_FROM_GROUP',
  'BAN_FROM_GROUP',
  'CANCEL_GROUP_BAN',
  'REMOVE_GROUP_ADMIN',
  'ADD_GROUP_ADMIN',
  'CREATE_GROUP',
  'PUBLISH_QDN_RESOURCE',
  'PUBLISH_MULTIPLE_QDN_RESOURCES',
  'GET_USER_ACCOUNT',
  'GET_LIST_ITEMS',
  'REENCRYPT_GROUP_KEYS',
  'START_CROSSCHAIN_SERVER',
  'NOTIFICATION_PERMISSION',
  'PRIVATE_DATA_CHANNEL',
];

// Permissions automatically granted for the same Q-App tab session when
// GET_USER_ACCOUNT is accepted. LOCK_TAB is a reversible, tab-scoped UI
// safeguard and therefore does not need a second prompt after authentication.
export const AUTO_GRANTED_PERMISSIONS_ON_AUTH = [
  'GET_USER_ACCOUNT',
  'LOCK_TAB',
  'GET_USER_WALLET',
  'GET_WALLET_BALANCE',
  'GET_USER_WALLET_INFO',
  'GET_USER_WALLET_TRANSACTIONS',
  'GET_LIST_ITEMS',
  'START_CROSSCHAIN_SERVER',
];

export function setSessionPermissions(tabId, qapName, permissions) {
  try {
    const validPermissions = permissions.filter((permission) =>
      VALID_SESSION_PERMISSIONS.includes(permission)
    );
    const notificationPermissions = validPermissions.filter(
      (permission) => permission === 'NOTIFICATION_PERMISSION'
    );
    const generalPermissions = validPermissions.filter(
      (permission) => permission !== 'NOTIFICATION_PERMISSION'
    );

    // Allowed again: no longer taken back.
    validPermissions.forEach((permission) =>
      forgetTakenBack(tabId, qapName, permission)
    );

    const savePermissions = (key, permissionsToSave) => {
      if (permissionsToSave.length === 0) return [];
      const existing = sessionPermissionsStore.get(key);
      const existingPermissions = existing?.permissions || [];
      const mergedPermissions = [
        ...new Set([...existingPermissions, ...permissionsToSave]),
      ];
      sessionPermissionsStore.set(key, {
        permissions: mergedPermissions,
        timestamp: Date.now(),
      });
      return mergedPermissions;
    };

    const mergedGeneralPermissions = savePermissions(
      getSessionPermissionKey(tabId, qapName),
      generalPermissions
    );
    const mergedNotificationPermissions = savePermissions(
      getAddressScopedSessionPermissionKey(tabId, qapName),
      notificationPermissions
    );
    sessionPermissionsChanged();

    return [
      ...new Set([
        ...mergedGeneralPermissions,
        ...mergedNotificationPermissions,
      ]),
    ];
  } catch (error) {
    console.error('Error setting session permissions:', error);
    throw error;
  }
}

/**
 * The user allowed again, in the panel, something taken back from the tab: it
 * is the tab's again until the tab closes.
 */
export function allowSessionPermissionAgain(tabId, qapName, permission) {
  setSessionPermissions(tabId, qapName, [permission]);
}

export function getSessionPermissions(tabId, qapName) {
  try {
    const sessionData = sessionPermissionsStore.get(
      getSessionPermissionKey(tabId, qapName)
    );
    const notificationSessionData = sessionPermissionsStore.get(
      getAddressScopedSessionPermissionKey(tabId, qapName)
    );

    return [
      ...new Set([
        ...(sessionData?.permissions || []),
        ...(notificationSessionData?.permissions || []),
      ]),
    ];
  } catch (error) {
    console.error('Error getting session permissions:', error);
    return [];
  }
}

export function hasSessionPermission(tabId, qapName, requestType) {
  try {
    const permissions = getSessionPermissions(tabId, qapName);
    return permissions.includes(requestType);
  } catch (error) {
    console.error('Error checking session permission:', error);
    return false;
  }
}

export function clearSessionPermissions(tabId, qapName) {
  try {
    sessionPermissionsStore.delete(getSessionPermissionKey(tabId, qapName));
    sessionPermissionsStore.delete(
      getAddressScopedSessionPermissionKey(tabId, qapName)
    );
    takenBackSessionPermissions.delete(getSessionPermissionKey(tabId, qapName));
    takenBackSessionPermissions.delete(
      getAddressScopedSessionPermissionKey(tabId, qapName)
    );
    sessionPermissionsChanged();
  } catch (error) {
    console.error('Error clearing session permissions:', error);
    throw error;
  }
}

export function clearAllSessionPermissions() {
  try {
    sessionPermissionsStore.clear();
    takenBackSessionPermissions.clear();
    sessionPermissionsChanged();
  } catch (error) {
    console.error('Error clearing all session permissions:', error);
    throw error;
  }
}

export function clearSessionPermissionsByTabId(tabId) {
  try {
    // Find all keys that start with this tabId and remove them
    const keysToDelete = [];
    for (const key of sessionPermissionsStore.keys()) {
      if (key.startsWith(`${tabId}-`)) {
        keysToDelete.push(key);
      }
    }
    keysToDelete.forEach((key) => sessionPermissionsStore.delete(key));
    for (const key of [...takenBackSessionPermissions.keys()]) {
      if (key.startsWith(`${tabId}-`)) takenBackSessionPermissions.delete(key);
    }
    sessionPermissionsChanged();
    clearRnsDestinationPermissionsByTabId(tabId);

    // Also cleanup any encrypted media associated with this tab
    cleanupEncryptedMediaByTabId(tabId).catch((error) => {
      console.error(
        'Error cleaning up encrypted media for tabId:',
        tabId,
        error
      );
    });
  } catch (error) {
    console.error('Error clearing session permissions by tabId:', error);
    throw error;
  }
}

// TODO: feature: add call to GET_FRIENDS_LIST
// NOT SURE IF TO IMPLEMENT: LINK_TO_QDN_RESOURCE, QDN_RESOURCE_DISPLAYED, SET_TAB_NOTIFICATIONS

function setupMessageListenerQortalRequest() {
  window.addEventListener('message', async (event) => {
    if (event.origin !== window.location.origin || event.source !== window) {
      return;
    }

    const request = event.data;

    // Ensure the message is from a trusted source
    const isFromExtension = request?.isExtension;
    const appInfo = request?.appInfo;
    if (request?.type !== 'backgroundMessage') return; // Only process messages of type 'backgroundMessage'

    // Handle actions based on the `request.action` value
    switch (request.action) {
      case 'GET_USER_ACCOUNT': {
        try {
          const res = await getUserAccount({
            isFromExtension,
            appInfo,
          });
          event.source!.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source!.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: 'Unable to get user account',
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }
      case 'SIGN_QAPP_IDENTITY': {
        try {
          const res = await signQappIdentityProof(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source!.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source!.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message || 'Unable to sign Q-App identity proof',
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'NOTIFICATION_PERMISSION': {
        try {
          const res = await getNotificationPermission({
            isFromExtension,
            appInfo,
          });
          event.source!.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source!.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message ?? 'Unable to get notification permission',
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'NOTIFICATION_HAS_PERMISSION': {
        try {
          const res = await notificationHasPermission({
            appInfo,
          });
          event.source!.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source!.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message ?? 'Unable to read notification permission',
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'WHICH_UI': {
        try {
          const res = await getWhichUI();
          event.source!.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source!.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: 'Unable to determine UI type',
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'ENCRYPT_DATA': {
        try {
          const res = await encryptData(request.payload, event.source);
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'ENCRYPT_QORTAL_GROUP_DATA': {
        try {
          const res = await encryptQortalGroupData(
            request.payload,
            event.source
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'DECRYPT_QORTAL_GROUP_DATA': {
        try {
          const res = await decryptQortalGroupData(
            request.payload,
            event.source
          );
          event.source!.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source!.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'DECRYPT_DATA': {
        try {
          const res = await decryptDataForQapp(request.payload);
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'GET_LIST_ITEMS': {
        try {
          const res = await getListItems(
            request.payload,
            appInfo,
            isFromExtension
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'ADD_LIST_ITEMS': {
        try {
          const res = await addListItems(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'DELETE_LIST_ITEM': {
        try {
          const res = await deleteListItems(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'PUBLISH_QDN_RESOURCE': {
        try {
          const res = await publishQDNResource(
            request.payload,
            event.source,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'PUBLISH_MULTIPLE_QDN_RESOURCES': {
        try {
          const res = await publishMultipleQDNResources(
            request.payload,
            event.source,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'VOTE_ON_POLL': {
        try {
          const res = await voteOnPoll(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'CREATE_POLL': {
        try {
          const res = await createPoll(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'SEND_CHAT_MESSAGE': {
        try {
          const res = await sendChatMessage(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'JOIN_GROUP': {
        try {
          const res = await joinGroup(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'DEPLOY_AT': {
        try {
          const res = await deployAt(request.payload, isFromExtension, appInfo);
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'GET_USER_WALLET': {
        try {
          const res = await getUserWallet(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'GET_WALLET_BALANCE': {
        try {
          const res = await getWalletBalance(
            request.payload,
            false,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'GET_USER_WALLET_TRANSACTIONS': {
        try {
          const res = await getUserWalletTransactions(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'GET_USER_WALLET_INFO': {
        try {
          const res = await getUserWalletInfo(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'GET_CROSSCHAIN_SERVER_INFO': {
        try {
          const res = await getCrossChainServerInfo(request.payload);
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'START_CROSSCHAIN_SERVER': {
        try {
          const res = await startCrossChainServer(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'GET_TX_ACTIVITY_SUMMARY': {
        try {
          const res = await getTxActivitySummary(request.payload);
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'GET_FOREIGN_FEE': {
        try {
          const res = await getForeignFee(request.payload);
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'UPDATE_FOREIGN_FEE': {
        try {
          const res = await updateForeignFee(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'GET_SERVER_CONNECTION_HISTORY': {
        try {
          const res = await getServerConnectionHistory(request.payload);
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'SET_CURRENT_FOREIGN_SERVER': {
        try {
          const res = await setCurrentForeignServer(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'ADD_FOREIGN_SERVER': {
        try {
          const res = await addForeignServer(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'REMOVE_FOREIGN_SERVER': {
        try {
          const res = await removeForeignServer(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'GET_DAY_SUMMARY': {
        try {
          const res = await getDaySummary(request.payload);
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'GET_NODE_INFO': {
        try {
          const res = await getNodeInfo(request.payload);
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'GET_NODE_STATUS': {
        try {
          const res = await getNodeStatus(request.payload);
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'SEND_COIN': {
        try {
          const res = await sendCoin(request.payload, isFromExtension, appInfo);
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          const serializedError = serializeQortalRequestError(error);
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              ...serializedError,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'CREATE_TRADE_BUY_ORDER': {
        try {
          const res = await createBuyOrder(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'CREATE_TRADE_SELL_ORDER': {
        try {
          const res = await createSellOrder(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'CANCEL_TRADE_SELL_ORDER': {
        try {
          const res = await cancelSellOrder(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'IS_USING_PUBLIC_NODE': {
        try {
          let isGateway = await isRunningGateway();
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: isGateway,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'ADMIN_ACTION': {
        try {
          const res = await adminAction(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'SIGN_TRANSACTION': {
        try {
          const res = await signTransaction(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'OPEN_NEW_TAB': {
        try {
          const res = await openNewTab(request.payload, isFromExtension);
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              ...serializeQortalRequestError(error),
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'OPEN_USER_LOOKUP': {
        try {
          const res = await openUserLookup(request.payload);
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              ...serializeQortalRequestError(error),
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'LOCK_TAB': {
        try {
          const res = await lockTab(request.payload, isFromExtension, appInfo);
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'UNLOCK_TAB': {
        try {
          const res = await unlockTab(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'CREATE_AND_COPY_EMBED_LINK': {
        try {
          const res = await createAndCopyEmbedLink(
            request.payload,
            isFromExtension
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'ENCRYPT_DATA_WITH_SHARING_KEY': {
        try {
          const res = await encryptDataWithSharingKey(
            request.payload,
            isFromExtension
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'DECRYPT_DATA_WITH_SHARING_KEY': {
        try {
          const res = await decryptDataWithSharingKey(
            request.payload,
            isFromExtension
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'DELETE_HOSTED_DATA': {
        try {
          const res = await deleteHostedData(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'GET_HOSTED_DATA': {
        try {
          const res = await getHostedData(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'SHOW_ACTIONS': {
        try {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: listOfAllQortalRequests,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'NOTIFICATION_ADD': {
        try {
          const res = await addNotificationSubscriptions(
            request.payload,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message ?? 'NOTIFICATION_ADD failed',
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'NOTIFICATION_GET': {
        try {
          const res = await getNotificationSubscriptions(
            request.payload,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message ?? 'NOTIFICATION_GET failed',
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'NOTIFICATION_MARK_SEEN': {
        try {
          const res = await markNotificationSeenInApp(request.payload, appInfo);
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message ?? 'NOTIFICATION_MARK_SEEN failed',
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'NOTIFICATION_REMOVE': {
        try {
          const res = await removeNotificationSubscriptions(
            request.payload,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message ?? 'NOTIFICATION_REMOVE failed',
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'REGISTER_NAME': {
        try {
          const res = await registerNameRequest(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'UPDATE_NAME': {
        try {
          const res = await updateNameRequest(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'LEAVE_GROUP': {
        try {
          const res = await leaveGroupRequest(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'INVITE_TO_GROUP': {
        try {
          const res = await inviteToGroupRequest(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'KICK_FROM_GROUP': {
        try {
          const res = await kickFromGroupRequest(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'BAN_FROM_GROUP': {
        try {
          const res = await banFromGroupRequest(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'CANCEL_GROUP_BAN': {
        try {
          const res = await cancelGroupBanRequest(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'ADD_GROUP_ADMIN': {
        try {
          const res = await addGroupAdminRequest(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'DECRYPT_AESGCM': {
        try {
          const res = await decryptAESGCMRequest(
            request.payload,
            isFromExtension
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'REMOVE_GROUP_ADMIN': {
        try {
          const res = await removeGroupAdminRequest(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'CANCEL_GROUP_INVITE': {
        try {
          const res = await cancelGroupInviteRequest(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'CREATE_GROUP': {
        try {
          const res = await createGroupRequest(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'UPDATE_GROUP': {
        try {
          const res = await updateGroupRequest(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'UPDATE_SUBSCRIPTIONS': {
        try {
          if (appInfo?.name?.toLowerCase() !== 'subscriptions') {
            throw new Error(
              'UPDATE_SUBSCRIPTIONS is only available to the Subscriptions app'
            );
          }
          triggerMemberGroupsFetch();
          event.source!.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: { ok: true },
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source!.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message ?? 'Unable to update subscriptions',
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'GET_ARRR_SYNC_STATUS': {
        try {
          const res = await getArrrSyncStatus(isFromExtension, appInfo);
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'SHOW_PDF_READER': {
        try {
          refuseWhileHubLocked();
          const file = request.payload?.blob;
          if (!file) {
            throw new Error('Missing blob');
          }
          // Q-Apps frequently hand over a Blob whose declared type is empty or
          // generic (QDN responses, `new Blob([bytes])`, file pickers). Only a
          // declaration that rules PDF out is rejected; PDF.js validates the
          // actual bytes.
          if (
            !isPdfReaderPayload(
              [file.type, request.payload?.mimeType],
              request.payload?.filename ?? file.name
            )
          )
            throw new Error('blob type must be application/pdf');
          const blob = isQAppFileReference(file)
            ? await file.readableBlob()
            : file;
          executeEvent('openPdf', { blob });
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: true,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              ...serializeQortalRequestError(error),
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'MULTI_ASSET_PAYMENT_WITH_PRIVATE_DATA': {
        try {
          const res = await multiPaymentWithPrivateData(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'TRANSFER_ASSET': {
        try {
          const res = await transferAssetRequest(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error?.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'BUY_NAME': {
        try {
          const res = await buyNameRequest(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'SELL_NAME': {
        try {
          const res = await sellNameRequest(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'CANCEL_SELL_NAME': {
        try {
          const res = await cancelSellNameRequest(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'SIGN_FOREIGN_FEES': {
        try {
          const res = await signForeignFees(
            request.payload,
            appInfo,
            isFromExtension
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'GET_PRIMARY_NAME': {
        try {
          // A Q-App the account was given to (GET_USER_ACCOUNT) gets the name
          // chosen in the account panel for it: the name it signs in and
          // publishes with. Any other app gets the node's answer for every
          // address, so the signed-in one doesn't stand out.
          const accountGiven =
            appInfo?.tabId != null &&
            Boolean(appInfo?.name) &&
            hasSessionPermission(
              appInfo.tabId,
              appInfo.name,
              'GET_USER_ACCOUNT'
            );
          const res = await nameForApp(request.payload?.address, {
            ownAddress: accountGiven ? getSignedInAddress() : null,
            primaryNameOf: getNameInfoForOthers,
            nameOwnerOf: getNameOwner,
            tabId: appInfo?.tabId,
          });
          const resData = res ? res : '';
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: resData,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'SESSION_PERMISSIONS': {
        try {
          const res = await sessionPermissions(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'REENCRYPT_GROUP_KEYS': {
        try {
          const res = await reEncryptQortalKeys(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      case 'PLAY_ENCRYPTED_MEDIA': {
        try {
          const res = await playEncryptedMedia(
            request.payload,
            isFromExtension,
            appInfo
          );
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              payload: res,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        } catch (error) {
          event.source.postMessage(
            {
              requestId: request.requestId,
              action: request.action,
              error: error.message,
              type: 'backgroundMessageResponse',
            },
            event.origin
          );
        }
        break;
      }

      default:
        break;
    }
  });
}

// Initialize the message listener
setupMessageListenerQortalRequest();
