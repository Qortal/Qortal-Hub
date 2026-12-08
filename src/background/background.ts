// @ts-nocheck
import { mergeChatPayloadUnderTransaction } from '../utils/chatPayloadMerge';
import '../qortal/qortal-requests.ts';
import { getNotificationOsPushDisabled } from '../qortal/qortal-requests';
import { NOTIFICATION_DISPLAY_DURATION_MS } from '../constants/notificationConstants';
import { isArray } from 'lodash';
import { uint8ArrayToObject } from '../encryption/encryption.ts';
import Base58 from '../encryption/Base58';
import {
  assertPublicKeyForAddress,
  isAddressShaped,
  isValidQortalAddress,
  publicKeyBelongsToAddress,
  PublicKeyMismatchError,
} from '../encryption/addressKeyCheck';
import {
  BalanceReadFailedError,
  checkValueTransferFee,
  InvalidRecipientError,
  isLookupSafeName,
  isValidPaymentAddress,
  parseAssetId,
  parseDecimalAmount,
  qortBalanceToAtomic,
  RecipientInvisibleCharactersError,
  RecipientLookupFailedError,
  RecipientNameNotFoundError,
  recipientFromNameRecord,
  type ResolvedRecipient,
} from '../transactions/paymentSafety';
import {
  type PaymentResult,
  readPaymentAnswer,
} from '../transactions/paymentAnswer';
import i18n from 'i18next';
import {
  base64ToUint8Array,
  decryptSingle,
  encryptSingle,
  objectToBase64,
} from '../qdn/encryption/group-encryption';
import ChatComputePowWorker from '../chatComputePow.worker.js?worker';
import { reusableGet } from '../qdn/publish/publish.ts';
import { signChat } from '../transactions/signChat';
import { createTransaction } from '../transactions/transactions';
import { decryptChatMessage } from '../utils/decryptChatMessage';
import { decryptStoredWallet } from '../utils/decryptWallet';
import { getWalletErrorMessage } from '../utils/walletErrorMessages';
import PhraseWallet from '../utils/generateWallet/phrase-wallet';
import { RequestQueueWithPromise } from '../utils/queue/queue';
import { validateAddress } from '../utils/validateAddress';
import {
  invalidateNotificationSession,
  notificationQueue,
} from '../utils/notificationSession';
import type { NotificationSessionToken } from '../utils/notificationQueue';
import {
  GENERAL_NOTIFICATION_TYPE_MARKER,
  notificationClickRoute,
  qchatNotificationIdForEvent,
} from '../utils/notificationClickRoute';
import { hasInvisibleCharacters } from '../utils/hasInvisibleCharacters';
import { ownerFromNameAnswer } from '../utils/chosenName';
import { joinNodeEndpoint, nodePathSegment } from '../utils/nodeEndpointPath';
import { Sha256 } from 'asmcrypto.js';
import { TradeBotRespondMultipleRequest } from '../transactions/TradeBotRespondMultipleRequest';
import {
  API_ENDPOINTS,
  EXT_NODE_QORTAL_LINK,
  getDefaultLocalNodeUrl,
  LOCALHOST_12391,
  RESOURCE_TYPE_NUMBER_GROUP_CHAT_REACTIONS,
  TIME_MINUTES_10_IN_MILLISECONDS,
  TIME_WEEKS_1_IN_MILLISECONDS,
  TIME_MINUTES_6_IN_MILLISECONDS,
} from '../constants/constants';
import {
  addDataPublishesCase,
  addEnteredQmailTimestampCase,
  addGroupNotificationTimestampCase,
  addTimestampEnterChatCase,
  addTimestampMentionCase,
  addUserSettingsCase,
  balanceCase,
  banFromGroupCase,
  cancelBanCase,
  cancelInvitationToGroupCase,
  checkLocalCase,
  createGroupCase,
  createPollCase,
  createRewardShareCase,
  decryptDirectCase,
  decryptGroupEncryptionCase,
  decryptSingleCase,
  decryptSingleForPublishesCase,
  decryptWalletCase,
  encryptAndPublishSymmetricKeyGroupChatCase,
  encryptAndPublishSymmetricKeyGroupChatForAdminsCase,
  encryptSingleCase,
  getApiKeyCase,
  getCustomNodesFromStorageCase,
  getDataPublishesCase,
  getEnteredQmailTimestampCase,
  getGroupDataSingleCase,
  getGroupNotificationTimestampCase,
  getRewardSharePrivateKeyCase,
  signPresenceMessageCase,
  signReticulumChatEventCase,
  deriveReticulumDmKeyCase,
  getRelayGroupHintsCase,
  decryptBoxWithMyKeyCase,
  encryptSupportMessageCase,
  decryptSupportMessageCase,
  encryptSupportAttachmentCase,
  decryptSupportAttachmentCase,
  getTempPublishCase,
  getThreadActivityCase,
  getTimestampEnterChatCase,
  getTimestampMentionCase,
  getUserSettingsCase,
  getWalletInfoCase,
  handleActiveGroupDataFromSocketCase,
  inviteToGroupCase,
  joinGroupCase,
  kickFromGroupCase,
  leaveGroupCase,
  listActionsCase,
  ltcBalanceCase,
  makeAdminCase,
  markAllMemberGroupsReadCase,
  nameCase,
  notifyAdminRegenerateSecretKeyCase,
  pauseAllQueuesCase,
  publishGroupEncryptedResourceCase,
  publishOnQDNCase,
  registerNameCase,
  removeAdminCase,
  removeRewardShareCase,
  resumeAllQueuesCase,
  saveTempPublishCase,
  sendChatDirectCase,
  sendChatGroupCase,
  sendCoinCase,
  setApiKeyCase,
  setCustomNodesCase,
  setGroupDataCase,
  setupGroupWebsocketCase,
  updateGroupCase,
  updateThreadActivityCase,
  updateNameCase,
  userInfoCase,
  validApiCase,
  validateGroupAdminsCase,
  validateGroupJoinRequestsCase,
  validateGroupMembersCase,
  versionCase,
  voteOnPollCase,
} from '../background/background-cases';
import {
  getData,
  removeKeysAndLogout,
  storeData,
} from '../utils/chromeStorage';
import TradeBotRespondRequest from '../transactions/TradeBotRespondRequest';
import { noteSentTransaction } from '../transactions/sentTransactions';

export let groupSecretkeys = {};

export function cleanUrl(url) {
  return url?.replace(/^(https?:\/\/)?(www\.)?/, '');
}

export function getProtocol(url) {
  if (url?.startsWith('https://')) {
    return 'https';
  } else if (url?.startsWith('http://')) {
    return 'http';
  } else {
    return 'unknown'; // If neither protocol is present
  }
}

export const gateways = [EXT_NODE_QORTAL_LINK];

export const groupApi = 'https://' + EXT_NODE_QORTAL_LINK;
export const groupApiSocket = 'wss://' + EXT_NODE_QORTAL_LINK;
export const groupApiLocal = getDefaultLocalNodeUrl();
export const groupApiSocketLocal = 'ws://' + LOCALHOST_12391;

const timeDifferenceForNotificationChatsBackground = 86400000;
const requestQueueAnnouncements = new RequestQueueWithPromise(1);

const generalNotificationPayloadById = new Map();

export function handleNotificationClick(notificationId) {
  if (typeof window?.electronAPI?.focusWindow === 'function') {
    window.electronAPI.focusWindow();
  }
  // Decode the notificationId if it was encoded
  const decodedNotificationId = decodeURIComponent(notificationId);

  // Determine the type of notification by parsing decodedNotificationId.
  // The classification lives in an import-free module so it can be tested
  // without the Electron shell: a mis-routed id means a click that lands
  // nowhere, and that is exactly what shipping the event-keyed id without this
  // branch did.
  const route = notificationClickRoute(decodedNotificationId);
  const isGeneralNotification = route === 'general';
  const isDirect = route === 'direct';
  const isGroup = route === 'group';
  const isGroupAnnouncement = route === 'group-announcement';
  const isNewThreadPost = route === 'thread-post';

  // Helper function to extract parameter values safely
  function getParameterValue(id, key) {
    const match = id.match(new RegExp(`${key}=([^_]+)`));
    return match ? match[1] : null;
  }
  const targetOrigin = window.location.origin;
  // Handle specific notification types and post the message accordingly
  if (isGeneralNotification) {
    const payload = generalNotificationPayloadById.get(notificationId);
    generalNotificationPayloadById.delete(notificationId);
    if (payload) {
      window.postMessage(
        { action: 'NOTIFICATION_OPEN_APP', payload },
        targetOrigin
      );
    }
  } else if (isDirect) {
    const fromValue = getParameterValue(decodedNotificationId, '_from');
    window.postMessage(
      { action: 'NOTIFICATION_OPEN_DIRECT', payload: { from: fromValue } },
      targetOrigin
    );
  } else if (isGroup) {
    const fromValue = getParameterValue(decodedNotificationId, '_from');
    window.postMessage(
      { action: 'NOTIFICATION_OPEN_GROUP', payload: { from: fromValue } },
      targetOrigin
    );
  } else if (isGroupAnnouncement) {
    const fromValue = getParameterValue(decodedNotificationId, '_from');
    window.postMessage(
      {
        action: 'NOTIFICATION_OPEN_ANNOUNCEMENT_GROUP',
        payload: { from: fromValue },
      },
      targetOrigin
    );
  } else if (isNewThreadPost) {
    const dataValue = getParameterValue(decodedNotificationId, '_data');
    try {
      const targetOrigin = window.location.origin;
      const dataParsed = JSON.parse(dataValue);
      window.postMessage(
        {
          action: 'NOTIFICATION_OPEN_THREAD_NEW_POST',
          payload: { data: dataParsed },
        },
        targetOrigin
      );
    } catch (error) {
      console.error(
        'Error parsing JSON data for thread post notification:',
        error
      );
    }
  }
}

const allQueues = {
  requestQueueAnnouncements: requestQueueAnnouncements,
};

const controlAllQueues = (action) => {
  Object.keys(allQueues).forEach((key) => {
    const val = allQueues[key];
    try {
      if (typeof val[action] === 'function') {
        val[action]();
      }
    } catch (error) {
      console.error(error);
    }
  });
};

export const clearAllQueues = () => {
  Object.keys(allQueues).forEach((key) => {
    const val = allQueues[key];
    try {
      val.clear();
    } catch (error) {
      console.error(error);
    }
  });
};

export const getForeignKey = async (foreignBlockchain) => {
  if (
    ['BITCOIN', 'LITECOIN', 'DOGECOIN', 'DIGIBYTE', 'RAVENCOIN'].includes(
      foreignBlockchain
    )
  ) {
    throw new Error(i18n.t('question:local_send.upgrade'));
  }

  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;

  switch (foreignBlockchain) {
    case 'PIRATECHAIN':
      return parsedData.arrrSeed58;
    default:
      return null;
  }
};

export const pauseAllQueues = () => controlAllQueues('pause');

export const resumeAllQueues = () => controlAllQueues('resume');

export const checkDifference = (
  createdTimestamp,
  diff = timeDifferenceForNotificationChatsBackground
) => {
  return Date.now() - createdTimestamp < diff;
};

export const getApiKeyFromStorage = async (): Promise<string | null> => {
  return getData<string>('apiKey').catch(() => null);
};

export const getCustomNodesFromStorage = async (): Promise<any | null> => {
  if (window?.walletStorage) {
    const res = await window.walletStorage.get('customNodes');

    return res || null;
  } else {
    return getData<any>('customNodes').catch(() => null);
  }
};

const getArbitraryEndpoint = async () => {
  const apiKey = await getApiKeyFromStorage(); // Retrieve apiKey asynchronously
  if (apiKey) {
    return `/arbitrary/resources/search`;
  } else {
    return `/arbitrary/resources/search`;
  }
};

export const getBaseApi = async (customApi?: string) => {
  if (customApi) {
    return customApi;
  }

  const apiKey = await getApiKeyFromStorage(); // Retrieve apiKey asynchronously

  if (apiKey?.url) {
    return apiKey?.url;
  } else {
    return groupApi;
  }
};

export const isUsingLocal = async () => {
  const apiKey = await getApiKeyFromStorage(); // Retrieve apiKey asynchronously
  if (apiKey?.url && !apiKey?.url?.includes('ext-node.qortal.link')) {
    return true;
  } else {
    return false;
  }
};

/**
 * The full node URL for `endpoint`, a path starting with "/", with the node API
 * key when one is set. Throws for a path the URL parser could rewrite (a "." or
 * ".." segment, raw or percent-encoded, a control character, or a "#" in the
 * path) and for one that would leave the node, so text from a Q-App can't
 * steer the key to another endpoint (see utils/nodeEndpointPath.ts).
 */
export const createEndpoint = async (endpoint, customApi?: string) => {
  if (customApi) {
    return joinNodeEndpoint(customApi, endpoint);
  }

  const apiKey = await getApiKeyFromStorage(); // Retrieve apiKey asynchronously

  if (apiKey?.url) {
    const url = joinNodeEndpoint(apiKey.url, endpoint);
    // Check if the endpoint already contains a query string
    const separator = endpoint.includes('?') ? '&' : '?';
    return `${url}${separator}apiKey=${apiKey?.apikey}`;
  } else {
    return joinNodeEndpoint(groupApi, endpoint);
  }
};

export const walletVersion = 2;

const pendingResponses = new Map();

let groups = null;
let socket;
let timeoutId;
let groupSocketTimeout;
let socketTimeout: any;
let interval;
let intervalThreads;

// Function to check each API endpoint
export async function findUsableApi() {
  for (const endpoint of API_ENDPOINTS) {
    try {
      const response = await fetch(`${endpoint}/admin/status`);
      if (!response.ok) throw new Error('Failed to fetch');

      const data = await response.json();
      if (data.isSynchronizing === false && data.syncPercent === 100) {
        console.log(`Usable API found: ${endpoint}`);
        return endpoint;
      } else {
        console.log(`API not ready: ${endpoint}`);
      }
    } catch (error) {
      console.error(`Error checking API ${endpoint}:`, error);
    }
  }

  throw new Error('No usable API found');
}

export function isExtMsg(data) {
  let isMsgFromExtensionGroup = true;
  try {
    const decode1 = atob(data);
    const decode2 = atob(decode1);
    const keyStr = decode2.slice(0, 10);

    // Convert the key string back to a number
    const highestKey = parseInt(keyStr, 10);
    if (isNaN(highestKey)) {
      isMsgFromExtensionGroup = false;
    }
  } catch (error) {
    isMsgFromExtensionGroup = false;
  }

  return isMsgFromExtensionGroup;
}

export function isUpdateMsg(data) {
  let isUpdateMessage = true;
  try {
    const decode1 = atob(data);
    const decode2 = atob(decode1);
    const keyStr = decode2.slice(10, 13);

    // Convert the key string back to a number
    const numberKey = parseInt(keyStr, 10);
    if (isNaN(numberKey)) {
      isUpdateMessage = false;
    } else if (numberKey !== RESOURCE_TYPE_NUMBER_GROUP_CHAT_REACTIONS) {
      isUpdateMessage = false;
    }
  } catch (error) {
    isUpdateMessage = false;
  }

  return isUpdateMessage;
}

const worker = new ChatComputePowWorker();

export async function performPowTask(chatBytes, difficulty) {
  return new Promise((resolve, reject) => {
    worker.onmessage = (e) => {
      if (e.data.error) {
        reject(new Error(e.data.error));
      } else {
        resolve(e.data);
      }
    };

    worker.onerror = (err) => {
      reject(err);
    };

    // Send the task to the worker
    worker.postMessage({
      chatBytes,
      path: `${import.meta.env.BASE_URL}memory-pow.wasm.full`, // TODO move into ./wasm/ folder
      difficulty,
    });
  });
}

async function getThreadActivity(): Promise<any | null> {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const key = `threadactivity-${address}`;

  return getData<any>(key).catch(() => null);
}

export function updateThreadActivity({
  threadId,
  qortalName,
  groupId,
  thread,
}: {
  threadId: string;
  qortalName: string;
  groupId: string;
  thread: any;
}) {
  getSaveWallet().then((wallet) => {
    const address = wallet.address0;
    const key = `threadactivity-${address}`;
    const currentTime = Date.now();

    // Retrieve the existing thread activity data
    const storedData = localStorage.getItem(key);

    let threads;

    if (!storedData) {
      // Initialize structure if no data found
      threads = {
        createdThreads: [],
        mostVisitedThreads: [],
        recentThreads: [],
        lastResetTime: 0,
      };
    } else {
      threads = JSON.parse(storedData);
    }

    const lastResetTime = threads.lastResetTime || 0;

    // Check if a week has passed since the last reset
    if (currentTime - lastResetTime > TIME_WEEKS_1_IN_MILLISECONDS) {
      // Reset visit counts and update the last reset time
      threads.mostVisitedThreads.forEach((thread) => (thread.visitCount = 0));
      threads.lastResetTime = currentTime;
    }

    // Update recent threads
    threads.recentThreads = threads.recentThreads.filter(
      (t) => t.threadId !== threadId
    );
    threads.recentThreads.unshift({
      threadId,
      qortalName,
      groupId,
      thread,
      visitCount: 1,
      lastVisited: currentTime,
    });
    threads.recentThreads = threads.recentThreads.slice(0, 2);

    // Update most visited threads
    const existingThread = threads.mostVisitedThreads.find(
      (t) => t.threadId === threadId
    );
    if (existingThread) {
      existingThread.visitCount += 1;
      existingThread.lastVisited = currentTime;
    } else {
      threads.mostVisitedThreads.push({
        threadId,
        qortalName,
        groupId,
        thread,
        visitCount: 1,
        lastVisited: currentTime,
      });
    }
    threads.mostVisitedThreads = threads.mostVisitedThreads.slice(0, 2);

    // Save the updated data to localStorage without blocking
    localStorage.setItem(key, JSON.stringify(threads));
  });
}

const forceCloseWebSocket = () => {
  if (socket) {
    clearTimeout(timeoutId);
    clearTimeout(groupSocketTimeout);
    clearTimeout(socketTimeout);
    timeoutId = null;
    groupSocketTimeout = null;
    socket.close(1000, 'forced');
    socket = null;
  }
};

export async function getNameInfo() {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const validApi = await getBaseApi();
  const response = await fetch(validApi + '/names/primary/' + address);
  const nameData = await response.json();
  if (nameData?.name) {
    return nameData.name;
  } else {
    return '';
  }
}

export async function getNameInfoForOthers(address) {
  if (!address) return '';
  const validApi = await getBaseApi();
  const response = await fetch(validApi + '/names/primary/' + address);
  const nameData = await response.json();
  if (nameData?.name) {
    return nameData?.name;
  } else {
    return '';
  }
}

/**
 * Who owns `name`, as the node says: the owner's address, null when there is
 * no such name, undefined when the node couldn't say.
 */
export async function getNameOwner(
  name: string
): Promise<string | null | undefined> {
  try {
    const validApi = await getBaseApi();
    const response = await fetch(
      `${validApi}/names/${encodeURIComponent(name)}`
    );
    return await ownerFromNameAnswer(response);
  } catch {
    return undefined;
  }
}

export async function getAddressInfo(address) {
  const validApi = await getBaseApi();
  const response = await fetch(validApi + '/addresses/' + address);
  const data = await response.json();

  if (!response?.ok && data?.error !== 124)
    throw new Error('Cannot retrieve address info'); // TODO translate
  if (data?.error === 124) {
    return {
      address,
    };
  }
  return data;
}

export async function getKeyPair() {
  const res = await getData<any>('keyPair').catch(() => null);
  if (res) {
    return res;
  } else {
    throw new Error('Wallet not authenticated');
  }
}

export async function getSaveWallet() {
  const res = await getData<any>('walletInfo').catch(() => null);
  if (res) {
    return res;
  } else {
    throw new Error('No wallet saved');
  }
}

export async function getWallets() {
  let res;
  if (window?.walletStorage) {
    res = await window.walletStorage.get('wallets');
    if (!res || res?.length === 0) {
      const prevWallets = await getData<any>('wallets').catch(() => null);
      if (prevWallets) {
        await window.walletStorage.set('wallets', prevWallets);
        res = prevWallets;
      }
    }
  } else {
    res = await getData<any>('wallets').catch(() => null);
  }

  if (res) {
    return res;
  } else {
    return null;
  }
}

export async function storeWallets(wallets) {
  if (window?.walletStorage) {
    await window.walletStorage.set('wallets', wallets);
  } else {
    storeData('wallets', wallets).catch((error) => {
      console.error(error);
    });
  }
}

export async function getUserInfo() {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const addressInfo = await getAddressInfo(address);
  const name = await getNameInfo();
  return {
    name,
    publicKey: wallet.publicKey,
    ...addressInfo,
  };
}

async function connection(hostname: string) {
  const isConnected = await getData<any>(hostname).catch(() => null);
  return isConnected;
}

/**
 * The account's QORT balance as the node answers it: a JSON number, 0 for an
 * address that never held QORT. When the node gives no balance (no answer, an
 * error answer, or one that isn't a balance) it throws BalanceReadFailedError:
 * no caller takes a failed read for an empty wallet, or lets a payment go
 * ahead on it.
 */
export async function getBalanceInfo() {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const validApi = await getBaseApi();

  const response = await fetch(
    validApi + '/addresses/balance/' + address
  ).catch(() => null);

  if (!response?.ok) throw new BalanceReadFailedError();
  const data = await response.json().catch(() => undefined);
  // Throws BalanceReadFailedError for anything that isn't a balance.
  qortBalanceToAtomic(data);
  return data;
}

/**
 * The account's balance of an asset, as Core writes it: decimal text such as
 * "12.50000000". `undefined` when the account never held the asset. Compare it
 * with `balanceToAtomic`, which reads it without rounding.
 */
export async function getAssetBalanceInfo(
  assetId: number
): Promise<string | undefined> {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const validApi = await getBaseApi();
  const response = await fetch(
    validApi +
      `/assets/balances?address=${address}&assetid=${assetId}&ordering=ASSET_BALANCE_ACCOUNT&limit=1`
  );

  if (!response?.ok) throw new Error('Cannot fetch asset balance');
  const data = await response.json();
  return data?.[0]?.balance;
}

export async function getAssetInfo(assetId: number) {
  const validApi = await getBaseApi();
  const response = await fetch(validApi + `/assets/info?assetId=${assetId}`);

  if (!response?.ok) throw new Error('Cannot fetch asset info');
  const data = await response.json();
  return data;
}

export async function getLTCBalance() {
  const wallet = await getSaveWallet();
  let _url = await createEndpoint(`/crosschain/ltc/walletbalance`);
  const keyPair = await getKeyPair();
  const parsedKeyPair = keyPair;
  let _body = parsedKeyPair.ltcPublicKey;
  const response = await fetch(_url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: _body,
  });
  if (response?.ok) {
    const data = await response.text();
    const dataLTCBalance = (Number(data) / 1e8).toFixed(8);
    return +dataLTCBalance;
  } else throw new Error('Unable to get LTC balance');
}

export async function parseErrorResponse(
  response,
  defaultMessage = 'Request failed'
) {
  let message = defaultMessage;

  try {
    // Attempt to parse JSON
    const json = await response.json();
    if (json?.message) {
      message = json.message;
    } else {
      // If JSON exists but no `message` field, include full JSON string
      message = JSON.stringify(json);
    }
  } catch (jsonError) {
    try {
      // Fallback to plain text
      const text = await response.text();
      message = text || response.statusText || message;
    } catch (textError) {
      // Fallback to statusText or defaultMessage
      message = response.statusText || message;
    }
  }

  return message;
}

const processTransactionVersion2Chat = async (body: any, customApi) => {
  // const validApi = await findUsableApi();
  const url = await createEndpoint(
    '/transactions/process?apiVersion=2',
    customApi
  );
  return fetch(url, {
    method: 'POST',
    headers: {},
    body: Base58.encode(body),
  }).then(async (response) => {
    try {
      const json = await response.clone().json();
      return json;
    } catch (e) {
      return await response.text();
    }
  });
};

export const processTransactionVersion2 = async (body: any) => {
  const url = await createEndpoint(`/transactions/process?apiVersion=2`);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', // Ensure the body is correctly parsed
      },
      body, // Convert body to JSON string
    });

    // if (!response.ok) {
    //   // If the response is not successful (status code is not 2xx)
    //   throw new Error(`HTTP error! Status: ${response.status}`);
    // }

    let json;
    try {
      json = await response.clone().json();
    } catch (jsonError) {
      try {
        const text = await response.text();
        return text;
      } catch (textError) {
        throw new Error(`Failed to parse response as both JSON and text.`);
      }
    }
    // Taken by the node: into the ongoing transactions window.
    noteSentTransaction(json);
    return json;
  } catch (error) {
    console.error('Error processing transaction:', error);
    throw error; // Re-throw the error after logging it
  }
};

/**
 * Signs and posts a QORT payment (sendCoin's `res`). `success` is true only
 * when the node's answer carries the payment's signature; `outcome` tells a
 * refusal from an answer that doesn't say whether the payment went through
 * (see transactions/paymentAnswer.ts).
 */
const transaction = async (
  { type, params, apiVersion, keyPair }: any,
  validApi
): Promise<PaymentResult> => {
  const tx = createTransaction(type, keyPair, params);
  let res;
  // A signed transaction ends with its 64-byte signature.
  const signature = Base58.encode(tx.signedBytes.slice(-64));

  if (apiVersion && apiVersion === 2) {
    const signedBytes = Base58.encode(tx.signedBytes);
    try {
      res = await processTransactionVersion2(signedBytes, validApi);
    } catch {
      // No answer was read, yet the payment may have reached the node.
    }
  }
  const outcome = readPaymentAnswer(res, signature);

  return {
    success: outcome === 'sent',
    outcome,
    data: res,
  };
};

const makeTransactionRequest = async (
  receiver,
  lastRef,
  amount,
  fee,
  keyPair,
  validApi
) => {
  const myTxnrequest = await transaction(
    {
      nonce: 0,
      type: 2,
      params: {
        recipient: receiver,
        // recipientName: recipientName,
        amount: amount,
        lastReference: lastRef,
        fee: fee,
      },
      apiVersion: 2,
      keyPair,
    },
    validApi
  );
  return myTxnrequest;
};

export const getLastRef = async () => {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const validApi = await getBaseApi();
  const response = await fetch(
    validApi + '/addresses/lastreference/' + address
  );
  if (!response?.ok) throw new Error('0 QORT in your balance');
  const data = await response.text();
  return data;
};

/**
 * The PAYMENT fee the node quotes, as decimal text ("0.01000000").
 *
 * The declaration said `Promise<number>` while the body returned `.toFixed(8)`,
 * a string. Nothing broke, because both callers parse the value, but the lie is
 * why a correct `const fee: string = ...` at the call site looked like a type
 * error. Declared for what it actually returns.
 */
export const sendQortFee = async (): Promise<string> => {
  const validApi = await getBaseApi();
  const response = await fetch(
    validApi + '/transactions/unitfee?txType=PAYMENT'
  );

  if (!response.ok) {
    throw new Error('Error when fetching join fee');
  }

  const data = await response.json();
  const qortFee = (Number(data) / 1e8).toFixed(8);
  return qortFee;
};

/**
 * Address and registered name for a payment recipient given as an address or
 * a name. An account ("Q…") or AT ("A…") address with a valid checksum is
 * returned without asking the node; text that decodes like an address but
 * fails the checksum is a mistyped address and is refused, also without asking
 * the node. A name with characters hasInvisibleCharacters flags is refused
 * before any lookup. A name is checked before it goes into the /names/<name>
 * path (encoded), and the owner the node returns must be a valid Qortal
 * address. Only the node's answer for an unknown name (HTTP 404, or JSON
 * error 401) is reported as a name that does not exist; any other failed
 * lookup is reported as a lookup that failed. Payments call this before their
 * confirmation, show the result, and pay the returned address, so nothing is
 * looked up again after approval.
 */
export async function resolveRecipient(
  receiver: unknown
): Promise<ResolvedRecipient> {
  const value = typeof receiver === 'string' ? receiver.trim() : '';
  if (isValidPaymentAddress(value)) return { address: value, name: '' };
  if (isAddressShaped(value)) throw new InvalidRecipientError();
  if (hasInvisibleCharacters(value)) {
    throw new RecipientInvisibleCharactersError();
  }
  if (!isLookupSafeName(value)) throw new InvalidRecipientError();

  const validApi = await getBaseApi();
  const url = `${validApi}/names/${nodePathSegment(value)}`;
  let response: Response;
  try {
    response = await fetch(url);
  } catch {
    throw new RecipientLookupFailedError(value);
  }
  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  const error = (data as { error?: unknown } | null)?.error;
  if (response?.status === 404 || error === 401) {
    throw new RecipientNameNotFoundError();
  }
  if (!response?.ok || !data || error) {
    throw new RecipientLookupFailedError(value);
  }
  return recipientFromNameRecord(value, data);
}

export async function getNameOrAddress(receiver) {
  try {
    const isAddress = validateAddress(receiver);
    if (isAddress) {
      return receiver;
    }
    const validApi = await getBaseApi();

    const response = await fetch(validApi + '/names/' + receiver);
    const data = await response.json();
    if (data?.owner) return data.owner;
    if (data?.error) {
      throw new Error('Name does not exist');
    }
    if (!response?.ok) throw new Error('Cannot fetch name');
    return { error: 'cannot validate address or name' };
  } catch (error) {
    throw new Error(error?.message || 'cannot validate address or name');
  }
}

/**
 * The public key of `receiver` (an account address) from the node, checked to
 * derive that address. Throws for anything that is not an account address, for
 * no key, and for another account's key.
 */
export async function getPublicKey(receiver) {
  try {
    if (!isValidQortalAddress(receiver)) {
      throw new PublicKeyMismatchError(receiver);
    }
    const validApi = await getBaseApi();

    const response = await fetch(validApi + '/addresses/publickey/' + receiver);
    if (!response?.ok) {
      throw new Error(
        i18n.t('question:message.error.fetch_recipient_public_key', {
          postProcess: 'capitalizeFirstChar',
        })
      );
    }

    const data = (await response.text()).trim();
    if (!data || data === 'false') {
      throw new Error(
        i18n.t('question:message.error.fetch_recipient_public_key', {
          postProcess: 'capitalizeFirstChar',
        })
      );
    }
    return assertPublicKeyForAddress(data, receiver);
  } catch (error) {
    throw new Error(error?.message || 'cannot validate address or name');
  }
}

const MAX_STORAGE_SIZE = 3 * 1024 * 1024; // 3MB in bytes

export async function getDataPublishes(groupId, type) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;

  return new Promise((resolve) => {
    getData<any>(`${address}-publishData`)
      .then((storedData) => {
        storedData = storedData || {}; // Initialize an empty object if no data
        const groupData = storedData[groupId] || {}; // Get data by groupId
        const typeData = groupData[type] || {}; // Get data by type

        resolve(typeData); // Resolve with the data inside the specific type
      })
      .catch((error) => {
        console.error('Error retrieving data:', error);
        resolve(null); // Return null in case of an error
      });
  });
}

export async function addDataPublishes(newData, groupId, type) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const nameIdentifier = `${newData.name}-${newData.identifier}`;

  // Prevent adding data larger than 50KB
  if (newData?.size > 50000) return false;

  return new Promise((res) => {
    getData<any>(`${address}-publishData`)
      .then((storedData) => {
        storedData = storedData || {}; // Initialize if no data found
        let groupData = storedData[groupId] || {}; // Initialize group data if not found
        let typeData = groupData[type] || {}; // Initialize type data if not found

        let totalSize = 0;

        // Calculate total size of all stored data
        Object.values(storedData).forEach((group) => {
          Object.values(group).forEach((type) => {
            Object.values(type).forEach((data) => {
              totalSize += data.size; // Accumulate data sizes
            });
          });
        });

        // Check if adding new data exceeds 3MB limit
        if (totalSize + newData.size > MAX_STORAGE_SIZE) {
          let dataEntries = Object.entries(typeData);
          dataEntries.sort((a, b) => a[1].timestampSaved - b[1].timestampSaved);

          // Remove oldest entries until there's enough space
          while (
            totalSize + newData.size > MAX_STORAGE_SIZE &&
            dataEntries.length > 0
          ) {
            const removedEntry = dataEntries.shift();
            totalSize -= removedEntry[1].size;
            delete typeData[removedEntry[0]]; // Remove from typeData
          }
        }

        // Add or update the new data if there's space
        if (totalSize + newData.size <= MAX_STORAGE_SIZE) {
          typeData[`${nameIdentifier}`] = newData;
          groupData[type] = typeData;
          storedData[groupId] = groupData;

          // Save updated structure back to localStorage
          storeData(`${address}-publishData`, storedData)
            .then(() => res(true)) // Successfully added
            .catch((error) => {
              console.error('Error saving data:', error);
              res(false); // Save failed
            });
        } else {
          console.error('Failed to add data, still exceeds storage limit.');
          res(false); // Failure due to storage limit
        }
      })
      .catch((error) => {
        console.error('Error retrieving data:', error);
        res(false); // Failure due to retrieval error
      });
  });
}

// Fetch user settings based on the key
export async function getUserSettings({ key }) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;

  return new Promise((resolve) => {
    getData<any>(`${address}-userSettings`)
      .then((storedData) => {
        storedData = storedData || {}; // Initialize empty object if no data
        const value = storedData[key] || null; // Get data by key

        resolve(value); // Resolve with the data for the specific key
      })
      .catch((error) => {
        resolve(null); // Return null in case of an error
      });
  });
}

// Add or update user settings
export async function addUserSettings({ keyValue }) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const { key, value } = keyValue;

  // No need to check size here, unless value is a large object. For simple settings, size checks aren't necessary.

  return new Promise((res) => {
    getData<any>(`${address}-userSettings`)
      .then((storedData) => {
        storedData = storedData || {}; // Initialize if no data found
        storedData[key] = value; // Update the key-value pair within stored data

        // Save updated structure back to localStorage
        storeData(`${address}-userSettings`, storedData)
          .then(() => res(true)) // Data successfully added
          .catch((error) => {
            console.error('Error saving data:', error);
            res(false); // Save failed
          });
      })
      .catch((error) => {
        console.error('Error retrieving data:', error);
        res(false); // Failure due to retrieval error
      });
  });
}

export async function decryptWallet({ password, wallet, walletVersion }) {
  try {
    const response = await decryptStoredWallet(password, wallet);
    const wallet2 = new PhraseWallet(response, walletVersion);
    const keyPair = wallet2._addresses[0].keyPair;
    const ltcPrivateKey =
      wallet2._addresses[0].ltcWallet.derivedMasterPrivateKey;
    const ltcPublicKey = wallet2._addresses[0].ltcWallet.derivedMasterPublicKey;
    const ltcAddress = wallet2._addresses[0].ltcWallet.address;
    const toSave = {
      privateKey: Base58.encode(keyPair.privateKey),
      publicKey: Base58.encode(keyPair.publicKey),
      ltcPrivateKey: ltcPrivateKey,
      ltcPublicKey: ltcPublicKey,
      arrrSeed58: wallet2._addresses[0].arrrWallet.seed58,
      btcAddress: wallet2._addresses[0].btcWallet.address,
      btcPublicKey: wallet2._addresses[0].btcWallet.derivedMasterPublicKey,
      btcPrivateKey: wallet2._addresses[0].btcWallet.derivedMasterPrivateKey,

      ltcAddress: wallet2._addresses[0].ltcWallet.address,

      dogeAddress: wallet2._addresses[0].dogeWallet.address,
      dogePublicKey: wallet2._addresses[0].dogeWallet.derivedMasterPublicKey,
      dogePrivateKey: wallet2._addresses[0].dogeWallet.derivedMasterPrivateKey,

      dgbAddress: wallet2._addresses[0].dgbWallet.address,
      dgbPublicKey: wallet2._addresses[0].dgbWallet.derivedMasterPublicKey,
      dgbPrivateKey: wallet2._addresses[0].dgbWallet.derivedMasterPrivateKey,

      rvnAddress: wallet2._addresses[0].rvnWallet.address,
      rvnPublicKey: wallet2._addresses[0].rvnWallet.derivedMasterPublicKey,
      rvnPrivateKey: wallet2._addresses[0].rvnWallet.derivedMasterPrivateKey,
    };
    await new Promise((resolve, reject) => {
      storeData('keyPair', toSave)
        .then(() => resolve(true))
        .catch((error) => {
          reject(new Error(error.message || 'Error saving data'));
        });
    });
    const newWallet = {
      ...wallet,
      publicKey: Base58.encode(keyPair.publicKey),
      ltcAddress: ltcAddress,
    };
    await new Promise((resolve, reject) => {
      storeData('walletInfo', newWallet)
        .then(() => resolve(true))
        .catch((error) => {
          reject(new Error(error.message || 'Error saving data'));
        });
    });

    return true;
  } catch (error) {
    throw new Error(getWalletErrorMessage(error));
  }
}

export async function signChatFunc(
  chatBytesArray,
  chatNonce,
  customApi,
  keyPair
) {
  let response;
  try {
    const signedChatBytes = signChat(chatBytesArray, chatNonce, keyPair);

    const res = await processTransactionVersion2Chat(
      signedChatBytes,
      customApi
    );
    response = res;
  } catch (e) {
    console.error(e);
    console.error(e.message);
    response = false;
  }
  return response;
}

function sbrk(size, heap) {
  let brk = 512 * 1024; // stack top
  let old = brk;
  brk += size;
  if (brk > heap.length) throw new Error('heap exhausted');
  return old;
}

export const computePow = async ({ chatBytes, path, difficulty }) => {
  let response = null;
  await new Promise((resolve, reject) => {
    const _chatBytesArray = Object.keys(chatBytes).map(function (key) {
      return chatBytes[key];
    });
    const chatBytesArray = new Uint8Array(_chatBytesArray);
    const chatBytesHash = new Sha256().process(chatBytesArray).finish().result;
    const memory = new WebAssembly.Memory({ initial: 256, maximum: 256 });
    const heap = new Uint8Array(memory.buffer);

    const hashPtr = sbrk(32, heap);
    const hashAry = new Uint8Array(memory.buffer, hashPtr, 32);
    hashAry.set(chatBytesHash);
    const workBufferLength = 8 * 1024 * 1024;
    const workBufferPtr = sbrk(workBufferLength, heap);
    const importObject = {
      env: {
        memory: memory,
      },
    };
    function loadWebAssembly(filename, imports) {
      // Fetch the file and compile it
      return fetch(filename)
        .then((response) => response.arrayBuffer())
        .then((buffer) => WebAssembly.compile(buffer))
        .then((module) => {
          // Create the instance.
          return new WebAssembly.Instance(module, importObject);
        });
    }
    loadWebAssembly(path).then((wasmModule) => {
      response = {
        nonce: wasmModule.exports.compute2(
          hashPtr,
          workBufferPtr,
          workBufferLength,
          difficulty
        ),
        chatBytesArray,
      };
      resolve();
    });
  });
  return response;
};

const getStoredData = async (key) => {
  return new Promise((resolve, reject) => {
    getData<any>(key)
      .then((data) => resolve(data))
      .catch((error) => reject(error));
  });
};

export async function handleActiveGroupDataFromSocket({ groups, directs }) {
  try {
    const targetOrigin = window.location.origin;
    window.postMessage(
      {
        action: 'SET_GROUPS',
        payload: groups,
      },
      targetOrigin
    );
    window.postMessage(
      {
        action: 'SET_DIRECTS',
        payload: directs,
      },
      targetOrigin
    );

    const activeData = {
      groups: groups || [], // Your groups data here
      directs: directs || [], // Your directs data here
    };
    // Save the active data to localStorage
    storeData('active-groups-directs', activeData).catch((error) => {
      console.error('Error saving data:', error);
    });
  } catch (error) {
    console.log(error);
  }
}

export async function sendChatGroup({
  groupId,
  typeMessage,
  chatReference,
  messageText,
}) {
  let _reference = new Uint8Array(64);
  self.crypto.getRandomValues(_reference);

  let reference = Base58.encode(_reference);
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };

  const txBody = {
    timestamp: Date.now(),
    groupID: Number(groupId),
    hasReceipient: 0,
    hasChatReference: chatReference ? 1 : 0,
    message: messageText,
    lastReference: reference,
    proofOfWorkNonce: 0,
    isEncrypted: 0, // Set default to not encrypted for groups
    isText: 1,
  };

  if (chatReference) {
    txBody['chatReference'] = chatReference;
  }

  const tx = await createTransaction(181, keyPair, txBody);

  const chatBytes = tx.chatBytes;
  const difficulty = 8;
  const { nonce, chatBytesArray } = await performPowTask(chatBytes, difficulty);

  let _response = await signChatFunc(chatBytesArray, nonce, null, keyPair);
  if (_response?.error) {
    throw new Error(_response?.message);
  }
  return _response;
}

export async function sendChatDirect({
  address,
  directTo,
  typeMessage,
  chatReference,
  messageText,
  publicKeyOfRecipient,
  otherData,
}) {
  let recipientPublicKey;
  let recipientAddress = address;
  if (publicKeyOfRecipient) {
    recipientPublicKey = publicKeyOfRecipient;
  } else {
    recipientAddress = await getNameOrAddress(directTo);
    recipientPublicKey = await getPublicKey(recipientAddress);
  }
  if (!recipientAddress) {
    recipientAddress = await getNameOrAddress(directTo);
  }

  if (!recipientPublicKey) throw new Error('Cannot retrieve publickey');
  // A key handed in by the caller is used only when it belongs to the
  // recipient; otherwise the key is fetched again, and getPublicKey checks it.
  recipientPublicKey = publicKeyBelongsToAddress(
    recipientPublicKey,
    recipientAddress
  )
    ? recipientPublicKey.trim()
    : await getPublicKey(recipientAddress);

  let _reference = new Uint8Array(64);
  self.crypto.getRandomValues(_reference);

  let reference = Base58.encode(_reference);
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };

  const finalJson = {
    message: messageText,
    version: 2,
    ...(otherData || {}),
  };
  const messageStringified = JSON.stringify(finalJson);

  const txBody = {
    timestamp: Date.now(),
    recipient: recipientAddress,
    recipientPublicKey: recipientPublicKey,
    hasChatReference: chatReference ? 1 : 0,
    message: messageStringified,
    lastReference: reference,
    proofOfWorkNonce: 0,
    isEncrypted: 1,
    isText: 1,
  };
  if (chatReference) {
    txBody['chatReference'] = chatReference;
  }
  const tx = await createTransaction(18, keyPair, txBody);

  const chatBytes = tx.chatBytes;
  const difficulty = 8;
  const { nonce, chatBytesArray } = await performPowTask(chatBytes, difficulty);

  let _response = await signChatFunc(chatBytesArray, nonce, null, keyPair);
  if (_response?.error) {
    throw new Error(_response?.message);
  }
  return _response;
}

export async function decryptSingleFunc({
  messages,
  secretKeyObject,
  skipDecodeBase64,
}) {
  const holdMessages = [];

  for (const message of messages) {
    try {
      const res = await decryptSingle({
        data64: message.data,
        secretKeyObject,
        skipDecodeBase64,
      });

      if (res) {
        const decryptToUnit8Array = base64ToUint8Array(res);
        const responseData = uint8ArrayToObject(decryptToUnit8Array);
        holdMessages.push({ ...message, decryptedData: responseData });
      }
    } catch (error) {
      console.error(error);
    }
  }
  return holdMessages;
}
export async function decryptSingleForPublishes({
  messages,
  secretKeyObject,
  skipDecodeBase64,
}) {
  const holdMessages = [];

  for (const message of messages) {
    try {
      const res = await decryptSingle({
        data64: message.data,
        secretKeyObject,
        skipDecodeBase64,
      });

      const decryptToUnit8Array = base64ToUint8Array(res);
      const responseData = uint8ArrayToObject(decryptToUnit8Array);
      holdMessages.push({ ...message, decryptedData: responseData });
    } catch (error) {
      console.error(error);
    }
  }
  return holdMessages;
}

export async function decryptDirectFunc({ messages, involvingAddress }) {
  let senderPublicKey;
  try {
    senderPublicKey = await getPublicKey(involvingAddress);
  } catch (error) {
    console.warn(
      '[DirectChat] Unable to decrypt direct messages: missing sender public key',
      {
        involvingAddress,
        error: error?.message || String(error),
      }
    );
    return [];
  }
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };
  return decryptDirectMessages(messages, keyPair, senderPublicKey);
}

export function decryptDirectMessages(messages, keyPair, senderPublicKey) {
  const holdMessages = [];
  for (const message of messages) {
    try {
      const decodedMessage = decryptChatMessage(
        message.data,
        keyPair.privateKey,
        senderPublicKey,
        message.reference
      );
      const parsedMessage = JSON.parse(decodedMessage);
      // The transaction's own sender, name, time and signature always win.
      holdMessages.push(
        mergeChatPayloadUnderTransaction(message, parsedMessage)
      );
    } catch (error) {
      console.error(error);
    }
  }
  return holdMessages;
}

export async function createBuyOrderTx({
  crosschainAtInfo,
  isGateway,
  foreignBlockchain,
}) {
  if (isGateway) {
    throw new Error(
      i18n.t('question:message.generic.no_action_public_node', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  }

  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const isPirateChain = foreignBlockchain === 'PIRATECHAIN';
  const atAddresses = crosschainAtInfo.map((order) => order.qortalAtAddress);
  const message = isPirateChain
    ? {
        atAddress: atAddresses[0],
        foreignKey: await getForeignKey(foreignBlockchain),
        receivingAddress: address,
      }
    : {
        addresses: atAddresses,
        foreignKey: await getForeignKey(foreignBlockchain),
        receivingAddress: address,
      };
  const txn = isPirateChain
    ? new TradeBotRespondRequest().createTransaction(message)
    : new TradeBotRespondMultipleRequest().createTransaction(message);
  const url = await createEndpoint(
    isPirateChain
      ? '/crosschain/tradebot/respond'
      : '/crosschain/tradebot/respondmultiple'
  );
  const responseFetch = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(txn),
  });
  const response = await responseFetch.json();
  if (response?.error && response?.message) {
    throw new Error(response.message);
  }
  if (!responseFetch.ok) throw new Error('Failed to submit buy order');

  const success = response !== false;
  return {
    callResponse: success ? response : 'ERROR',
    extra: {
      message: success
        ? 'Transaction processed successfully!'
        : 'Unable to execute buy order',
      atAddresses: isPirateChain ? [atAddresses[0]] : atAddresses,
      senderAddress: address,
      // Without the query: it holds the node API key. Same as the local
      // trade path (local-trade-funding.ts).
      node: url.split('?')[0],
    },
  };
}

export async function sendChatNotification(
  res,
  groupId,
  secretKeyObject,
  numberOfMembers
) {
  try {
    const data = await objectToBase64({
      type: 'notification',
      subType: 'new-group-encryption',
      data: {
        timestamp: res.timestamp,
        name: res.name,
        message: `${res.name} has updated the encryption key`,
        numberOfMembers,
      },
    });

    encryptSingle({
      data64: data,
      secretKeyObject: secretKeyObject,
    })
      .then((res2) => {
        pauseAllQueues();
        sendChatGroup({
          groupId,
          typeMessage: undefined,
          chatReference: undefined,
          messageText: res2,
        })
          .then(() => {})
          .catch((error) => {
            console.error('1', error.message);
          })
          .finally(() => {
            resumeAllQueues();
          });
      })
      .catch((error) => {
        console.error('2', error.message);
      });
  } catch (error) {
    console.log(error);
  }
}

export const getFee = async (txType) => {
  const timestamp = Date.now();
  const data = await reusableGet(
    `/transactions/unitfee?txType=${txType}&timestamp=${timestamp}`
  );
  const arbitraryFee = (Number(data) / 1e8).toFixed(8);

  return {
    timestamp,
    fee: arbitraryFee,
  };
};

export async function leaveGroup({ groupId }) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const lastReference = await getLastRef();
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };
  const feeres = await getFee('LEAVE_GROUP');

  const tx = await createTransaction(32, keyPair, {
    fee: feeres.fee,
    registrantAddress: address,
    rGroupId: groupId,
    lastReference: lastReference,
  });

  const signedBytes = Base58.encode(tx.signedBytes);

  const res = await processTransactionVersion2(signedBytes);
  if (!res?.signature)
    throw new Error(res?.message || 'Transaction was not able to be processed');
  return res;
}

export async function joinGroup({ groupId }) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const lastReference = await getLastRef();
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };
  const feeres = await getFee('JOIN_GROUP');

  const tx = await createTransaction(31, keyPair, {
    fee: feeres.fee,
    registrantAddress: address,
    rGroupId: groupId,
    lastReference: lastReference,
  });

  const signedBytes = Base58.encode(tx.signedBytes);

  const res = await processTransactionVersion2(signedBytes);
  if (!res?.signature)
    throw new Error(res?.message || 'Transaction was not able to be processed');
  return res;
}

export async function cancelInvitationToGroup({
  groupId,
  qortalAddress,
  txGroupId = 0,
}) {
  const lastReference = await getLastRef();
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };
  const feeres = await getFee('CANCEL_GROUP_INVITE');

  const tx = await createTransaction(30, keyPair, {
    fee: feeres.fee,
    recipient: qortalAddress,
    rGroupId: groupId,
    lastReference: lastReference,
    groupID: txGroupId,
  });

  const signedBytes = Base58.encode(tx.signedBytes);

  const res = await processTransactionVersion2(signedBytes);
  if (!res?.signature)
    throw new Error(res?.message || 'Transaction was not able to be processed');
  return res;
}

export async function cancelBan({ groupId, qortalAddress, txGroupId = 0 }) {
  const lastReference = await getLastRef();
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };
  const feeres = await getFee('CANCEL_GROUP_BAN');

  const tx = await createTransaction(27, keyPair, {
    fee: feeres.fee,
    recipient: qortalAddress,
    rGroupId: groupId,
    lastReference: lastReference,
    groupID: txGroupId,
  });

  const signedBytes = Base58.encode(tx.signedBytes);

  const res = await processTransactionVersion2(signedBytes);
  if (!res?.signature)
    throw new Error(res?.message || 'Transaction was not able to be processed');
  return res;
}
export async function registerName({ name, description = '' }) {
  const lastReference = await getLastRef();
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };
  const feeres = await getFee('REGISTER_NAME');

  const tx = await createTransaction(3, keyPair, {
    fee: feeres.fee,
    name,
    value: description || '',
    lastReference: lastReference,
  });

  const signedBytes = Base58.encode(tx.signedBytes);

  const res = await processTransactionVersion2(signedBytes);
  if (!res?.signature)
    throw new Error(res?.message || 'Transaction was not able to be processed');
  return res;
}
export async function updateName({ newName, oldName, description }) {
  const lastReference = await getLastRef();
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };
  const feeres = await getFee('UPDATE_NAME');

  const tx = await createTransaction(4, keyPair, {
    fee: feeres.fee,
    name: oldName,
    newName,
    newData: description || '',
    lastReference: lastReference,
  });

  const signedBytes = Base58.encode(tx.signedBytes);

  const res = await processTransactionVersion2(signedBytes);
  if (!res?.signature)
    throw new Error(res?.message || 'Transaction was not able to be processed');
  return res;
}
export async function makeAdmin({ groupId, qortalAddress, txGroupId = 0 }) {
  const lastReference = await getLastRef();
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };
  const feeres = await getFee('ADD_GROUP_ADMIN');

  const tx = await createTransaction(24, keyPair, {
    fee: feeres.fee,
    recipient: qortalAddress,
    rGroupId: groupId,
    lastReference: lastReference,
    groupID: txGroupId,
  });

  const signedBytes = Base58.encode(tx.signedBytes);

  const res = await processTransactionVersion2(signedBytes);
  if (!res?.signature)
    throw new Error(res?.message || 'Transaction was not able to be processed');
  return res;
}

export async function removeAdmin({ groupId, qortalAddress, txGroupId = 0 }) {
  const lastReference = await getLastRef();
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };
  const feeres = await getFee('REMOVE_GROUP_ADMIN');

  const tx = await createTransaction(25, keyPair, {
    fee: feeres.fee,
    recipient: qortalAddress,
    rGroupId: groupId,
    lastReference: lastReference,
    groupID: txGroupId,
  });

  const signedBytes = Base58.encode(tx.signedBytes);

  const res = await processTransactionVersion2(signedBytes);
  if (!res?.signature)
    throw new Error(res?.message || 'Transaction was not able to be processed');
  return res;
}

export async function banFromGroup({
  groupId,
  qortalAddress,
  rBanReason = '',
  rBanTime,
  txGroupId = 0,
}) {
  const lastReference = await getLastRef();
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };
  const feeres = await getFee('GROUP_BAN');

  const tx = await createTransaction(26, keyPair, {
    fee: feeres.fee,
    recipient: qortalAddress,
    rGroupId: groupId,
    rBanReason: rBanReason,
    rBanTime,
    lastReference: lastReference,
    groupID: txGroupId,
  });

  const signedBytes = Base58.encode(tx.signedBytes);

  const res = await processTransactionVersion2(signedBytes);
  if (!res?.signature)
    throw new Error(res?.message || 'Transaction was not able to be processed');
  return res;
}

export async function kickFromGroup({
  groupId,
  qortalAddress,
  rBanReason = '',
  txGroupId = 0,
}) {
  const lastReference = await getLastRef();
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };
  const feeres = await getFee('GROUP_KICK');

  const tx = await createTransaction(28, keyPair, {
    fee: feeres.fee,
    recipient: qortalAddress,
    rGroupId: groupId,
    rBanReason: rBanReason,
    lastReference: lastReference,
    groupID: txGroupId,
  });

  const signedBytes = Base58.encode(tx.signedBytes);

  const res = await processTransactionVersion2(signedBytes);
  if (!res?.signature)
    throw new Error(res?.message || 'Transaction was not able to be processed');
  return res;
}

/**
 * Builds, signs and sends one TRANSFER_ASSET to `recipient`, an address.
 * `approvedFee` is the fee the user saw in the confirmation: a higher fee from
 * the node is refused before signing, as is any fee above the fixed ceiling
 * (see checkValueTransferFee). The transfer is signed once; a failure is
 * thrown to the caller, never retried here.
 */
export async function transferAsset({
  amount,
  recipient,
  assetId,
  approvedFee,
}: {
  amount: unknown;
  recipient: string;
  assetId: unknown;
  approvedFee?: unknown;
}) {
  if (!isValidPaymentAddress(recipient)) throw new InvalidRecipientError();
  const parsedAmount = parseDecimalAmount(amount);
  const parsedAssetId = parseAssetId(assetId);
  const lastReference = await getLastRef();
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };
  const feeres = await getFee('TRANSFER_ASSET');
  const fee = checkValueTransferFee(feeres.fee, approvedFee);

  const tx = await createTransaction(12, keyPair, {
    fee,
    recipient: recipient,
    amount: parsedAmount.value,
    assetId: parsedAssetId,
    lastReference: lastReference,
  });

  const signedBytes = Base58.encode(tx.signedBytes);

  const res = await processTransactionVersion2(signedBytes);
  if (!res?.signature)
    throw new Error(res?.message || 'Transaction was not able to be processed');
  return res;
}

export async function createGroup({
  groupName,
  groupDescription,
  groupType,
  groupApprovalThreshold,
  minBlock,
  maxBlock,
}) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  if (!address) throw new Error('Cannot find user');
  const lastReference = await getLastRef();
  const feeres = await getFee('CREATE_GROUP');
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };

  const tx = await createTransaction(22, keyPair, {
    fee: feeres.fee,
    registrantAddress: address,
    rGroupName: groupName,
    rGroupDesc: groupDescription,
    rGroupType: groupType,
    rGroupApprovalThreshold: groupApprovalThreshold,
    rGroupMinimumBlockDelay: minBlock,
    rGroupMaximumBlockDelay: maxBlock,
    lastReference: lastReference,
  });

  const signedBytes = Base58.encode(tx.signedBytes);

  const res = await processTransactionVersion2(signedBytes);
  if (!res?.signature)
    throw new Error(res?.message || 'Transaction was not able to be processed');
  return res;
}
export async function sellName({ name, sellPrice }) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  if (!address) throw new Error('Cannot find user');
  const lastReference = await getLastRef();
  const feeres = await getFee('SELL_NAME');
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };

  const tx = await createTransaction(5, keyPair, {
    fee: feeres.fee,
    name,
    sellPrice: sellPrice,
    lastReference: lastReference,
  });

  const signedBytes = Base58.encode(tx.signedBytes);

  const res = await processTransactionVersion2(signedBytes);
  if (!res?.signature)
    throw new Error(res?.message || 'Transaction was not able to be processed');
  return res;
}

export async function cancelSellName({ name }) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  if (!address) throw new Error('Cannot find user');
  const lastReference = await getLastRef();
  const feeres = await getFee('SELL_NAME');
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };

  const tx = await createTransaction(6, keyPair, {
    fee: feeres.fee,
    name,
    lastReference: lastReference,
  });

  const signedBytes = Base58.encode(tx.signedBytes);

  const res = await processTransactionVersion2(signedBytes);
  if (!res?.signature)
    throw new Error(res?.message || 'Transaction was not able to be processed');
  return res;
}

export async function buyName({ name, sellerAddress, sellPrice }) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  if (!address) throw new Error('Cannot find user');
  const lastReference = await getLastRef();
  const feeres = await getFee('BUY_NAME');
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };

  const tx = await createTransaction(7, keyPair, {
    fee: feeres.fee,
    name,
    sellPrice,
    recipient: sellerAddress,
    lastReference: lastReference,
  });

  const signedBytes = Base58.encode(tx.signedBytes);

  const res = await processTransactionVersion2(signedBytes);
  if (!res?.signature)
    throw new Error(res?.message || 'Transaction was not able to be processed');
  return res;
}
export async function updateGroup({
  groupId,
  newOwner,
  newIsOpen,
  newDescription,
  newApprovalThreshold,
  newMinimumBlockDelay,
  newMaximumBlockDelay,
  txGroupId = 0,
}) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  if (!address) throw new Error('Cannot find user');
  const lastReference = await getLastRef();
  const feeres = await getFee('UPDATE_GROUP');
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };

  const tx = await createTransaction(23, keyPair, {
    fee: feeres.fee,
    _groupId: groupId,
    newOwner,
    newIsOpen,
    newDescription,
    newApprovalThreshold,
    newMinimumBlockDelay,
    newMaximumBlockDelay,
    lastReference: lastReference,
    groupID: txGroupId,
  });

  const signedBytes = Base58.encode(tx.signedBytes);

  const res = await processTransactionVersion2(signedBytes);
  if (!res?.signature)
    throw new Error(res?.message || 'Transaction was not able to be processed');
  return res;
}
export async function inviteToGroup({
  groupId,
  qortalAddress,
  inviteTime,
  txGroupId = 0,
}) {
  const address = await getNameOrAddress(qortalAddress);
  if (!address) throw new Error('Cannot find user');
  const lastReference = await getLastRef();
  const feeres = await getFee('GROUP_INVITE');
  const resKeyPair = await getKeyPair();
  const parsedData = resKeyPair;
  const uint8PrivateKey = Base58.decode(parsedData.privateKey);
  const uint8PublicKey = Base58.decode(parsedData.publicKey);
  const keyPair = {
    privateKey: uint8PrivateKey,
    publicKey: uint8PublicKey,
  };

  const tx = await createTransaction(29, keyPair, {
    groupID: txGroupId,
    fee: feeres.fee,
    recipient: address,
    rGroupId: groupId,
    rInviteTime: inviteTime,
    lastReference: lastReference,
  });

  const signedBytes = Base58.encode(tx.signedBytes);

  const res = await processTransactionVersion2(signedBytes);
  if (!res?.signature)
    throw new Error(res?.message || 'Transaction was not able to be processed');
  return res;
}

/**
 * Signs and sends a QORT PAYMENT.
 *
 * `receiver` may be an address (including an AT) or a registered name; a name is
 * resolved here, and that resolution is the address paid.
 *
 * The guarantee this range adds is about the *fee*, not the recipient: a caller
 * that showed the user a fee passes it as `approvedFee`, and a higher fee from
 * the node is then refused before anything is signed. Without `approvedFee` only
 * the fixed fee ceiling applies.
 *
 * Callers that have already resolved the name should pass the address, so the
 * address the confirmation displayed is the address paid. `get.ts` and the Send
 * QORT dialog both do; passing a name means this function resolves it a second
 * time, after the confirmation, and a name whose owner changed in between would
 * pay the new owner. The previous wording claimed every caller resolves first,
 * which the message-channel caller does not.
 */
export async function sendCoin(
  {
    password,
    amount,
    receiver,
    approvedFee,
  }: {
    password?: string | null;
    amount: unknown;
    receiver: string;
    approvedFee?: unknown;
  },
  skipConfirmPassword
) {
  try {
    if (!validateAddress(receiver) && hasInvisibleCharacters(receiver)) {
      throw new RecipientInvisibleCharactersError();
    }
    const parsedAmount = parseDecimalAmount(amount);

    const { address: confirmReceiver } = await resolveRecipient(receiver);
    const wallet = await getSaveWallet();
    let keyPair = '';
    if (skipConfirmPassword) {
      const resKeyPair = await getKeyPair();

      const parsedData = resKeyPair;
      const uint8PrivateKey = Base58.decode(parsedData.privateKey);
      const uint8PublicKey = Base58.decode(parsedData.publicKey);
      keyPair = {
        privateKey: uint8PrivateKey,
        publicKey: uint8PublicKey,
      };
    } else {
      const response = await decryptStoredWallet(password, wallet);
      const wallet2 = new PhraseWallet(
        response,
        wallet?.version || walletVersion
      );

      keyPair = wallet2._addresses[0].keyPair;
    }

    const lastRef = await getLastRef();
    const fee = checkValueTransferFee(await sendQortFee(), approvedFee);
    const validApi = null;

    const res = await makeTransactionRequest(
      confirmReceiver,
      lastRef,
      parsedAmount.value,
      fee,
      keyPair,
      validApi
    );

    return { res, validApi };
  } catch (error) {
    throw new Error(error.message);
  }
}

function fetchMessages(apiCall) {
  let retryDelay = 2000; // Start with a 2-second delay
  const maxDuration = 360000 * 2; // Maximum duration set to 12 minutes
  const startTime = Date.now(); // Record the start time

  // Promise to handle polling logic
  return new Promise((resolve, reject) => {
    const attemptFetch = async () => {
      if (Date.now() - startTime > maxDuration) {
        return reject(new Error('Maximum polling time exceeded'));
      }

      try {
        const response = await fetch(apiCall);
        const data = await response.json();
        if (data && data.length > 0) {
          resolve(data[0]); // Resolve the promise when data is found
        } else {
          setTimeout(attemptFetch, retryDelay);
          retryDelay = Math.min(retryDelay * 2, 360000); // Ensure delay does not exceed 6 minutes
        }
      } catch (error) {
        reject(error); // Reject the promise on error
      }
    };

    attemptFetch(); // Initial call to start the polling
  });
}

async function listenForChatMessage({
  nodeBaseUrl,
  senderAddress,
  senderPublicKey,
  timestamp,
}) {
  try {
    let validApi = '';
    const checkIfNodeBaseUrlIsAcceptable = API_ENDPOINTS.find(
      (item) => item === nodeBaseUrl
    );
    if (checkIfNodeBaseUrlIsAcceptable) {
      validApi = checkIfNodeBaseUrlIsAcceptable;
    } else {
      validApi = await findUsableApi();
    }
    const wallet = await getSaveWallet();
    const address = wallet.address0;
    const before = timestamp + 5000;
    const after = timestamp - 5000;
    const apiCall = `${validApi}/chat/messages?involving=${senderAddress}&involving=${address}&reverse=true&limit=1&before=${before}&after=${after}&encoding=BASE64`;
    const encodedMessageObj = await fetchMessages(apiCall);

    const resKeyPair = await getKeyPair();
    const parsedData = resKeyPair;
    const uint8PrivateKey = Base58.decode(parsedData.privateKey);
    const uint8PublicKey = Base58.decode(parsedData.publicKey);
    const keyPair = {
      privateKey: uint8PrivateKey,
      publicKey: uint8PublicKey,
    };

    const decodedMessage = decryptChatMessage(
      encodedMessageObj.data,
      keyPair.privateKey,
      senderPublicKey,
      encodedMessageObj.reference
    );
    return { secretCode: decodedMessage };
  } catch (error) {
    console.error(error);
    throw new Error(error.message);
  }
}

export function removeDuplicateWindow(popupUrl) {
  // chrome.windows.getAll(
  //   { populate: true, windowTypes: ["popup"] },
  //   (windows) => {
  //     // Filter to find popups matching the specific URL
  //     const existingPopupsPending = windows.filter(
  //       (w) =>
  //         w.tabs &&
  //         w.tabs.some(
  //           (tab) => tab.pendingUrl && tab.pendingUrl.startsWith(popupUrl)
  //         )
  //     );
  //     const existingPopups = windows.filter(
  //       (w) =>
  //         w.tabs &&
  //         w.tabs.some((tab) => tab.url && tab.url.startsWith(popupUrl))
  //     );
  //     if (existingPopupsPending.length > 1) {
  //       chrome.windows.remove(
  //         existingPopupsPending?.[0]?.tabs?.[0]?.windowId,
  //         () => {}
  //       );
  //     } else if (
  //       existingPopupsPending.length > 0 &&
  //       existingPopups.length > 0
  //     ) {
  //       chrome.windows.remove(
  //         existingPopupsPending?.[0]?.tabs?.[0]?.windowId,
  //         () => {}
  //       );
  //     }
  //   }
  // );
}

export async function checkLocalFunc() {
  const apiKey = await getApiKeyFromStorage();
  return !!apiKey;
}

export async function getTempPublish() {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const key = `tempPublish-${address}`;
  const res = await getData<any>(key).catch(() => null);

  if (res) {
    const parsedData = res;
    const currentTime = Date.now();

    // Filter through each top-level key (e.g., "announcement") and then through its nested entries
    const filteredData = Object.fromEntries(
      Object.entries(parsedData).map(([category, entries]) => {
        // Filter out entries inside each category that are older than 6 minutes
        const filteredEntries = Object.fromEntries(
          Object.entries(entries).filter(([entryKey, entryValue]) => {
            return (
              currentTime - entryValue.timestampSaved <
              TIME_MINUTES_6_IN_MILLISECONDS
            );
          })
        );
        return [category, filteredEntries];
      })
    );

    if (JSON.stringify(filteredData) !== JSON.stringify(parsedData)) {
      await storeData(key, filteredData);
    }
    return filteredData;
  } else {
    return {};
  }
}

export async function saveTempPublish({ data, key }) {
  const existingTemp = await getTempPublish();
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const newTemp = {
    ...existingTemp,
    [key]: {
      ...(existingTemp[key] || {}),
      [data.identifier]: {
        data,
        timestampSaved: Date.now(),
      },
    },
  };

  return await new Promise((resolve, reject) => {
    storeData(`tempPublish-${address}`, newTemp)
      .then(() => resolve(newTemp[key]))
      .catch((error) => {
        reject(new Error(error.message || 'Error saving data'));
      });
  });
}

export async function getTimestampEnterChat() {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const key = `enter-chat-timestamp-${address}`;
  const res = await getData<any>(key).catch(() => null);
  if (res) {
    const parsedData = res;
    return parsedData;
  } else {
    return {};
  }
}

export async function getTimestampMention() {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const key = `enter-mention-timestamp-${address}`;
  const res = await getData<any>(key).catch(() => null);
  if (res) {
    const parsedData = res;
    return parsedData;
  } else {
    return {};
  }
}

export async function getTimestampGroupAnnouncement() {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const key = `group-announcement-${address}`;
  const res = await getData<any>(key).catch(() => null);
  if (res) {
    const parsedData = res;
    return parsedData;
  } else {
    return {};
  }
}

export async function addTimestampGroupAnnouncement({
  groupId,
  timestamp,
  seenTimestamp,
}) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const data = (await getTimestampGroupAnnouncement()) || {};
  data[groupId] = {
    notification: timestamp,
    seentimestamp: seenTimestamp ? true : false,
  };
  return await new Promise((resolve, reject) => {
    storeData(`group-announcement-${address}`, data)
      .then(() => resolve(true))
      .catch((error) => {
        reject(new Error(error.message || 'Error saving data'));
      });
  });
}

export async function getTimestampLatestPayment() {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const key = `latest-payment-${address}`;
  const res = await getData<any>(key).catch(() => null);
  if (res) {
    const parsedData = res;
    return parsedData;
  } else return 0;
}

export async function addTimestampLatestPayment(timestamp) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;

  return await new Promise((resolve, reject) => {
    storeData(`latest-payment-${address}`, timestamp)
      .then(() => resolve(true))
      .catch((error) => {
        reject(new Error(error.message || 'Error saving data'));
      });
  });
}

export async function addEnteredQmailTimestamp() {
  const wallet = await getSaveWallet();
  const address = wallet.address0;

  return await new Promise((resolve, reject) => {
    storeData(`qmail-entered-timestamp-${address}`, Date.now())
      .then(() => resolve(true))
      .catch((error) => {
        reject(new Error(error.message || 'Error saving data'));
      });
  });
}

export async function getEnteredQmailTimestamp() {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const key = `qmail-entered-timestamp-${address}`;
  const res = await getData<any>(key).catch(() => null);
  if (res) {
    const parsedData = res;
    return parsedData;
  } else {
    return null;
  }
}

async function getGroupData() {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const key = `group-data-${address}`;
  const res = await getData<any>(key).catch(() => null);
  if (res) {
    const parsedData = res;
    return parsedData;
  } else {
    return {};
  }
}

export async function getGroupDataSingle(groupId) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const key = `group-data-${address}`;
  const res = await getData<any>(key).catch(() => null);
  if (res) {
    const parsedData = res;
    return parsedData[groupId] || null;
  } else {
    return null;
  }
}

export async function setGroupData({
  groupId,
  secretKeyData,
  secretKeyResource,
  admins,
}) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const data = (await getGroupData()) || {};
  data[groupId] = {
    timestampLastSet: Date.now(),
    admins,
    secretKeyData,
    secretKeyResource,
  };
  return await new Promise((resolve, reject) => {
    storeData(`group-data-${address}`, data)
      .then(() => resolve(true))
      .catch((error) => {
        reject(new Error(error.message || 'Error saving data'));
      });
  });
}

export async function addTimestampEnterChat({ groupId, timestamp }) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const data = await getTimestampEnterChat();
  data[groupId] = timestamp;
  return await new Promise((resolve, reject) => {
    storeData(`enter-chat-timestamp-${address}`, data)
      .then(() => resolve(true))
      .catch((error) => {
        reject(new Error(error.message || 'Error saving data'));
      });
  });
}

/** Marks every listed member group chat read (single read/write per store — avoids parallel races). */
export async function markAllMemberGroupsRead(groupIds) {
  if (!Array.isArray(groupIds) || groupIds.length === 0) {
    return true;
  }
  const now = Date.now();
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const enterData = (await getTimestampEnterChat()) || {};
  const announcementData = (await getTimestampGroupAnnouncement()) || {};

  for (const groupId of groupIds) {
    if (groupId == null || groupId === '') continue;
    enterData[groupId] = now;
    announcementData[groupId] = {
      notification: now,
      seentimestamp: true,
    };
  }

  await new Promise((resolve, reject) => {
    storeData(`enter-chat-timestamp-${address}`, enterData)
      .then(() => resolve(true))
      .catch((error) => {
        reject(new Error(error.message || 'Error saving data'));
      });
  });

  await new Promise((resolve, reject) => {
    storeData(`group-announcement-${address}`, announcementData)
      .then(() => resolve(true))
      .catch((error) => {
        reject(new Error(error.message || 'Error saving data'));
      });
  });

  return true;
}

export async function addTimestampMention({ groupId, timestamp }) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const data = await getTimestampMention();
  data[groupId] = timestamp;
  return await new Promise((resolve, reject) => {
    storeData(`enter-mention-timestamp-${address}`, data)
      .then(() => resolve(true))
      .catch((error) => {
        reject(new Error(error.message || 'Error saving data'));
      });
  });
}

export async function notifyAdminRegenerateSecretKey({
  groupName,
  adminAddress,
}) {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const name = await getNameInfo(address);
  const nameOrAddress = name || address;
  await sendChatDirect({
    directTo: adminAddress,
    typeMessage: undefined,
    chatReference: undefined,
    messageText: `<p>Member ${nameOrAddress} has requested that you regenerate the group's secret key. Group: ${groupName}</p>`,
  });
  return true;
}

function setupMessageListener() {
  window.addEventListener('message', async (event) => {
    if (event.origin !== window.location.origin || event.source !== window) {
      return;
    }
    const request = event.data;

    // Check if the message is intended for this listener
    if (request?.type !== 'backgroundMessage') return; // Only process messages of type 'backgroundMessage'

    switch (request.action) {
      case 'version':
        versionCase(request, event);
        break;

      // case "storeWalletInfo":
      //   storeWalletInfoCase(request, event);
      //   break;

      case 'getWalletInfo':
        getWalletInfoCase(request, event);
        break;
      case 'validApi':
        validApiCase(request, event);
        break;
      case 'validateGroupMembers':
        validateGroupMembersCase(request, event);
        break;
      case 'validateGroupAdmins':
        validateGroupAdminsCase(request, event);
        break;
      case 'validateGroupJoinRequests':
        validateGroupJoinRequestsCase(request, event);
        break;
      case 'name':
        nameCase(request, event);
        break;
      case 'userInfo':
        userInfoCase(request, event);
        break;
      case 'decryptWallet':
        decryptWalletCase(request, event);
        break;
      case 'startNotificationCheck':
        startNotificationCheck();
        break;
      case 'balance':
        balanceCase(request, event);
        break;
      case 'ltcBalance':
        ltcBalanceCase(request, event);
        break;
      case 'sendCoin':
        sendCoinCase(request, event);
        break;
      case 'inviteToGroup':
        inviteToGroupCase(request, event);
        break;
      case 'saveTempPublish':
        saveTempPublishCase(request, event);
        break;
      case 'getTempPublish':
        getTempPublishCase(request, event);
        break;
      case 'createGroup':
        createGroupCase(request, event);
        break;
      case 'updateGroup':
        updateGroupCase(request, event);
        break;
      case 'cancelInvitationToGroup':
        cancelInvitationToGroupCase(request, event);
        break;
      case 'leaveGroup':
        leaveGroupCase(request, event);
        break;
      case 'joinGroup':
        joinGroupCase(request, event);
        break;
      case 'kickFromGroup':
        kickFromGroupCase(request, event);
        break;
      case 'banFromGroup':
        banFromGroupCase(request, event);
        break;
      case 'addDataPublishes':
        addDataPublishesCase(request, event);
        break;
      case 'getDataPublishes':
        getDataPublishesCase(request, event);
        break;
      case 'addUserSettings':
        addUserSettingsCase(request, event);
        break;
      case 'cancelBan':
        cancelBanCase(request, event);
        break;
      case 'registerName':
        registerNameCase(request, event);
        break;
      case 'updateName':
        updateNameCase(request, event);
        break;
      case 'createPoll':
        createPollCase(request, event);
        break;
      case 'voteOnPoll':
        voteOnPollCase(request, event);
        break;
      case 'makeAdmin':
        makeAdminCase(request, event);
        break;
      case 'removeAdmin':
        removeAdminCase(request, event);
        break;
      case 'addTimestampEnterChat':
        addTimestampEnterChatCase(request, event);
        break;
      case 'markAllMemberGroupsRead':
        markAllMemberGroupsReadCase(request, event);
        break;
      case 'setApiKey':
        setApiKeyCase(request, event);
        break;
      case 'setCustomNodes':
        setCustomNodesCase(request, event);
        break;
      case 'getApiKey':
        getApiKeyCase(request, event);
        break;
      case 'getCustomNodesFromStorage':
        getCustomNodesFromStorageCase(request, event);
        break;
      case 'notifyAdminRegenerateSecretKey':
        notifyAdminRegenerateSecretKeyCase(request, event);
        break;
      case 'addGroupNotificationTimestamp':
        addGroupNotificationTimestampCase(request, event);
        break;
      case 'setGroupData':
        setGroupDataCase(request, event);
        break;
      case 'getGroupDataSingle':
        getGroupDataSingleCase(request, event);
        break;
      case 'getTimestampEnterChat':
        getTimestampEnterChatCase(request, event);
        break;
      case 'listActions':
        listActionsCase(request, event);
        break;
      case 'addTimestampMention':
        addTimestampMentionCase(request, event);
        break;
      case 'getTimestampMention':
        getTimestampMentionCase(request, event);
        break;
      case 'getGroupNotificationTimestamp':
        getGroupNotificationTimestampCase(request, event);
        break;
      case 'encryptAndPublishSymmetricKeyGroupChat':
        encryptAndPublishSymmetricKeyGroupChatCase(request, event);
        break;
      case 'encryptAndPublishSymmetricKeyGroupChatForAdmins':
        encryptAndPublishSymmetricKeyGroupChatForAdminsCase(request, event);
        break;
      case 'publishGroupEncryptedResource':
        publishGroupEncryptedResourceCase(request, event);
        break;
      case 'publishOnQDN':
        publishOnQDNCase(request, event);
        break;
      case 'getUserSettings':
        getUserSettingsCase(request, event);
        break;
      case 'handleActiveGroupDataFromSocket':
        handleActiveGroupDataFromSocketCase(request, event);
        break;
      case 'getThreadActivity':
        getThreadActivityCase(request, event);
        break;
      case 'updateThreadActivity':
        updateThreadActivityCase(request, event);
        break;
      case 'decryptGroupEncryption':
        decryptGroupEncryptionCase(request, event);
        break;
      case 'encryptSingle':
        encryptSingleCase(request, event);
        break;
      case 'decryptSingle':
        decryptSingleCase(request, event);
        break;
      case 'pauseAllQueues':
        pauseAllQueuesCase(request, event);
        break;
      case 'resumeAllQueues':
        resumeAllQueuesCase(request, event);
        break;
      case 'checkLocal':
        checkLocalCase(request, event);
        break;
      case 'decryptSingleForPublishes':
        decryptSingleForPublishesCase(request, event);
        break;
      case 'decryptDirect':
        decryptDirectCase(request, event);
        break;
      case 'sendChatGroup':
        sendChatGroupCase(request, event);
        break;
      case 'sendChatDirect':
        sendChatDirectCase(request, event);
        break;
      case 'setupGroupWebsocket':
        setupGroupWebsocketCase(request, event);
        break;
      case 'createRewardShare':
        createRewardShareCase(request, event);
        break;
      case 'getRewardSharePrivateKey':
        getRewardSharePrivateKeyCase(request, event);
        break;
      case 'signPresenceMessage':
        signPresenceMessageCase(request, event);
        break;
      case 'signReticulumChatEvent':
        signReticulumChatEventCase(request, event);
        break;
      case 'deriveReticulumDmKey':
        deriveReticulumDmKeyCase(request, event);
        break;
      case 'getRelayGroupHints':
        getRelayGroupHintsCase(request, event);
        break;
      case 'decryptBoxWithMyKey':
        decryptBoxWithMyKeyCase(request, event);
        break;
      case 'encryptSupportMessage':
        encryptSupportMessageCase(request, event);
        break;
      case 'decryptSupportMessage':
        decryptSupportMessageCase(request, event);
        break;
      case 'encryptSupportAttachment':
        encryptSupportAttachmentCase(request, event);
        break;
      case 'decryptSupportAttachment':
        decryptSupportAttachmentCase(request, event);
        break;
      case 'removeRewardShare':
        removeRewardShareCase(request, event);
        break;
      case 'addEnteredQmailTimestamp':
        addEnteredQmailTimestampCase(request, event);
        break;
      case 'getEnteredQmailTimestamp':
        getEnteredQmailTimestampCase(request, event);
        break;
      case 'logout':
        {
          try {
            const logoutFunc = async () => {
              forceCloseWebSocket();
              clearAllQueues();
              // Ends the notification session, so anything still queued for the
              // account being logged out is skipped rather than presented under
              // the next one. The array clear inside it is not enough on its
              // own: a drain already past its shift re-checks the epoch, and a
              // Q-Chat handler still awaiting its settings finds its captured
              // token stale when it finally tries to enqueue.
              invalidateNotificationSession();
              if (interval) {
                // for announcement notification
                clearInterval(interval);
                interval = null;
              }
              if (notificationCheckInterval) {
                clearInterval(notificationCheckInterval);
                notificationCheckInterval = null;
              }
              groupSecretkeys = {};
              const wallet = await getSaveWallet();
              const address = wallet.address0;
              const key1 = `tempPublish-${address}`;
              const key2 = `group-data-${address}`;
              const key3 = `${address}-publishData`;
              const keysToRemove = [
                'keyPair',
                'walletInfo',
                'active-groups-directs',
                key1,
                key2,
                key3,
              ];

              removeKeysAndLogout(keysToRemove, event, request);
            };
            logoutFunc();
          } catch (error) {
            console.log(error);
          }
        }

        break;
      default:
        break;
    }
  });
}

setupMessageListener();

const checkGroupList = async () => {
  try {
    const wallet = await getSaveWallet();
    const address = wallet.address0;
    const url = await createEndpoint(
      `/chat/active/${address}?encoding=BASE64&haschatreference=false`
    );
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
      },
    });
    const data = await response.json();
    const copyGroups = [...(data?.groups || [])];
    const findIndex = copyGroups?.findIndex((item) => item?.groupId === 0);
    if (findIndex !== -1) {
      copyGroups[findIndex] = {
        ...(copyGroups[findIndex] || {}),
        groupId: '0',
      };
    }
    const filteredGroups = copyGroups;

    const sortedGroups = filteredGroups.sort(
      (a, b) => (b.timestamp || 0) - (a.timestamp || 0)
    );
    const sortedDirects = (data?.direct || [])
      .filter(
        (item) =>
          item?.name !== 'extension-proxy' &&
          item?.address !== 'QSMMGSgysEuqDCuLw3S4cHrQkBrh3vP3VH' // TODO put address in a specific file
      )
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

    handleActiveGroupDataFromSocket({
      groups: sortedGroups,
      directs: sortedDirects,
    });
  } catch (error) {
    console.log(error);
  }
};

export const checkNewMessages = async () => {
  // This check awaits settings before it presents, exactly as the notification
  // queue does, so it needs the same ownership check: logout can end the session
  // while a lookup here is in flight.
  const session = notificationQueue.captureSession();
  try {
    let mutedGroups = (await getUserSettings({ key: 'mutedGroups' })) || [];
    if (!isArray(mutedGroups)) mutedGroups = [];
    mutedGroups.push('0');
    let myName = '';
    const userData = await getUserInfo();
    if (userData?.name) {
      myName = userData.name;
    }

    const newAnnouncements = [];
    const activeData = (await getStoredData('active-groups-directs')) || {
      groups: [],
      directs: [],
    };
    const groups = activeData?.groups;
    if (!groups || groups?.length === 0) return;
    const savedtimestamp = await getTimestampGroupAnnouncement();

    await Promise.all(
      groups.map(async (group) => {
        try {
          const identifier = `grp-${group.groupId}-anc-`;
          const endpoint = await getArbitraryEndpoint();
          const url = await createEndpoint(
            `${endpoint}?mode=ALL&service=DOCUMENT&identifier=${identifier}&limit=1&includemetadata=false&offset=0&reverse=true&prefix=true`
          );
          const response = await requestQueueAnnouncements.enqueue(() => {
            return fetch(url, {
              method: 'GET',
              headers: {
                'Content-Type': 'application/json',
              },
            });
          });
          const responseData = await response.json();

          const latestMessage = responseData.filter(
            (pub) => pub?.name !== myName
          )[0];

          if (!latestMessage) {
            return; // continue to the next group
          }

          if (
            checkDifference(latestMessage.created) &&
            (!savedtimestamp[group.groupId] ||
              latestMessage.created >
                savedtimestamp?.[group.groupId]?.notification)
          ) {
            newAnnouncements.push(group);
            await addTimestampGroupAnnouncement({
              groupId: group.groupId,
              timestamp: Date.now(),
            });
            // save new timestamp
          }
        } catch (error) {
          console.error(error); // Handle error if needed
        }
      })
    );

    const isDisableNotifications =
      (await getUserSettings({ key: 'disable-push-notifications' })) || false;
    // Awaited above; logout may have ended the session while it was in flight.
    if (!notificationQueue.isSessionCurrent(session)) return;

    if (
      newAnnouncements.length > 0 &&
      !mutedGroups.includes(newAnnouncements[0]?.groupId) &&
      !isDisableNotifications
    ) {
      // Create a unique notification ID with type and group announcement details
      const notificationId = encodeURIComponent(
        'chat_notification_' +
          Date.now() +
          '_type=group-announcement' +
          `_from=${newAnnouncements[0]?.groupId}`
      );

      const title = 'New group announcement!';
      const body = `You have received a new announcement from ${newAnnouncements[0]?.groupName}`;

      // Create and show the notification
      const notification = new window.Notification(title, {
        body,
        icon: window.location.origin + '/qortal192.png',
        data: { id: notificationId },
      });

      // Handle notification click with specific actions based on `notificationId`
      notification.onclick = () => {
        handleNotificationClick(notificationId);
        notification.close(); // Clean up the notification on click
      };

      // Automatically close the notification after 5 seconds if it’s not clicked
      setTimeout(() => {
        notification.close();
      }, 10000); // Close after 5 seconds
    }
    const savedtimestampAfter = await getTimestampGroupAnnouncement();
    const targetOrigin = window.location.origin;

    window.postMessage(
      {
        action: 'SET_GROUP_ANNOUNCEMENTS',
        payload: savedtimestampAfter,
      },
      targetOrigin
    );
  } catch (error) {
    console.log(error);
  }
};

// The queue itself lives in src/utils/notificationSession.ts, because the
// Q-Chat handlers that submit to it need the same session epoch to prove which
// account their work belongs to. They capture it before their first await and
// pass it here, so an item that resumes after an account switch is dropped.
// See src/utils/notificationQueue.ts for the ownership rules.

export const fireOsNotificationPayment = async (
  notificationPayload,
  title,
  messageBody,
  icon,
  qortalLink,
  internalPayload,
  deliveryMethod: 'native' | 'ephemeral' = 'native',
  groupContext?: { groupId: number; channelId: string },
  eventId?: string,
  /**
   * Queue identity, independent of `eventId`.
   *
   * `eventId` also drives the notification id the OS routes a click by, and a
   * Q-Chat event id routes to `general`. A direct message must keep its own
   * routing id, so it passes a key here instead of an event id: the queue still
   * deduplicates and can cancel it, and the click still opens the DM.
   */
  queueKey?: string,
  /**
   * The session the work that produced this notification was started under.
   *
   * Callers that await before calling this — every Q-Chat handler looks its
   * settings up, and some fetch channel metadata — capture the token at the top
   * of the handler and pass it here. Without it the item would be stamped with
   * the *current* epoch, which after a logout/login is the new account's, and
   * the queue's ownership guards would read it as that account's notification:
   * the previous account's sender name, group name and preview would be shown.
   */
  session?: NotificationSessionToken
) => {
  // Record which account queues this item, resolved from the wallet read that
  // starts here rather than at presentation time. The settings lookup below
  // reads whichever account is authenticated when it runs, so this is the only
  // way to tell whether that is still the account the notification belongs to.
  //
  // Started before the enqueue so the submission is stamped synchronously: the
  // queue's session epoch is captured at that moment, not after the read settles.
  const queuedForAddress = getSaveWallet()
    .then((wallet) => String(wallet?.address0 || ''))
    .catch(() => '');

  // Keyed on the event when one is supplied. A post that reaches two handlers
  // calls this twice, and the queue drains one item every few seconds, so
  // without a key both items survive the drain and the user gets two desktop
  // notifications for one message. The id is also the cancel key, so a DM
  // deleted while its notification waits can drop it.
  const effectiveQueueKey =
    queueKey ?? (eventId ? qchatNotificationIdForEvent(eventId) : null);

  const presentNotification = async (isSessionCurrent: () => boolean) => {
    try {
      const isDisableNotifications =
        (await getUserSettings({ key: 'disable-push-notifications' })) || false;
      // Awaited above, so the session may have ended while it was in flight.
      if (!isSessionCurrent()) return;
      if (isDisableNotifications) return;

      if (
        notificationPayload?.event === 'RESOURCE_PUBLISHED' &&
        notificationPayload?.appName
      ) {
        const osPushDisabled = await getNotificationOsPushDisabled(
          notificationPayload.appName
        );
        if (!isSessionCurrent()) return;
        if (osPushDisabled) return;
      }

      // A queued item outlives the account that produced it. Presenting it under
      // a different account would show the previous account's sender name and
      // message body, decided by the new account's settings. Compared by address
      // as well as by session, because a session can end and a new one begin
      // without the queue noticing if the epoch was already captured.
      const [ownedByAddress, currentAddress] = await Promise.all([
        queuedForAddress,
        getSaveWallet()
          .then((wallet) => String(wallet?.address0 || ''))
          .catch(() => ''),
      ]);
      if (!isSessionCurrent()) return;
      // An item queued while nobody was signed in has no owner. Presenting it
      // would show it under whichever account signs in next, which is the same
      // leak as a cross-account item — the narrow gap left when the address
      // check only fired for a non-empty owner. Work started for an account
      // that logged out before the wallet read settled cannot be attributed, so
      // it is dropped rather than guessed at.
      if (!ownedByAddress) return;
      if (currentAddress !== ownedByAddress) return;

      // Keyed on the event when one is supplied, so the main-process sink can
      // dedupe: it replaces an entry with the same id rather than adding a
      // second one. `Date.now()` here meant every call looked like a new
      // notification, so a post that reached two handlers produced two desktop
      // notifications no matter what the renderer decided.
      //
      // Non-Q-Chat notifications (payments, app resources) have no eventId and
      // keep the clock-derived id.
      const notificationId = encodeURIComponent(
        // Event-keyed when we have an event, so the sink can replace an entry
        // rather than stack a second notification for the same post. Otherwise
        // a clock-derived id, which carries the type marker the router needs.
        qchatNotificationIdForEvent(eventId) ??
          'general_notification_' + Date.now() + GENERAL_NOTIFICATION_TYPE_MARKER
      );

      generalNotificationPayloadById.set(
        notificationId,
        internalPayload ||
          (qortalLink ? { link: qortalLink } : { openWallets: true })
      );

      if (
        deliveryMethod === 'native' &&
        window.reticulumChat?.showNotification
      ) {
        await window.reticulumChat.showNotification({
          title,
          body: messageBody,
          icon: typeof icon === 'string' ? icon : undefined,
          notificationId,
          data: internalPayload || {},
          groupContext,
          eventId,
        });
      } else {
        const notification = new window.Notification(title, {
          body: messageBody,
          icon,
          data: { id: notificationId },
        });

        notification.onclick = () => {
          handleNotificationClick(notificationId);
          notification.close();
        };

        setTimeout(() => {
          generalNotificationPayloadById.delete(notificationId);
          notification.close();
        }, NOTIFICATION_DISPLAY_DURATION_MS);
      }
    } catch (error) {
      console.error(error);
    }
  };

  // `session`, when supplied, is checked at submission: if the session that
  // produced this notification has ended, the queue drops the item outright. A
  // handler that resumed after a logout/login therefore cannot present the
  // previous account's sender, group name and preview — it never gets queued.
  notificationQueue.enqueue(
    presentNotification,
    effectiveQueueKey ?? undefined,
    session
  );
};

/**
 * Drops a queued notification that is no longer wanted.
 *
 * A direct message can be deleted while its notification is still waiting in the
 * drain queue several seconds out. Without this the message pops up after the
 * user has already removed it.
 *
 * Takes the queue key, not an event id: a DM is queued under
 * `dmNotificationQueueKey`, because using its event id as the notification id
 * would re-route a click away from the conversation.
 */
export const cancelQueuedNotification = (queueKey: string | null) => {
  const key = String(queueKey ?? '').trim();
  if (key) notificationQueue.cancel(key);
};

const checkActiveChatsForNotifications = async () => {
  try {
    checkGroupList();
  } catch (error) {
    console.log(error);
  }
};

export const checkThreads = async (bringBack) => {
  // See checkNewMessages: awaited lookups below can outlive the session.
  const session = notificationQueue.captureSession();
  try {
    let myName = '';
    const userData = await getUserInfo();
    if (userData?.name) {
      myName = userData.name;
    }
    const newAnnouncements = [];
    const dataToBringBack = [];
    const threadActivity = await getThreadActivity();
    if (!threadActivity) return null;

    const selectedThreads = [
      ...threadActivity.createdThreads.slice(0, 2),
      ...threadActivity.mostVisitedThreads.slice(0, 2),
      ...threadActivity.recentThreads.slice(0, 2),
    ];

    if (selectedThreads?.length === 0) return null;
    const tempData = {};
    for (const thread of selectedThreads) {
      try {
        const identifier = `thmsg-${thread?.threadId}`;
        const endpoint = await getArbitraryEndpoint();
        const url = await createEndpoint(
          `${endpoint}?mode=ALL&service=DOCUMENT&identifier=${identifier}&limit=1&includemetadata=false&offset=${0}&reverse=true&prefix=true`
        );
        const response = await fetch(url, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
          },
        });
        const responseData = await response.json();

        const latestMessage = responseData.filter(
          (pub) => pub?.name !== myName
        )[0];

        if (!latestMessage) {
          continue;
        }

        if (
          checkDifference(latestMessage.created) &&
          latestMessage.created > thread?.lastVisited &&
          (!thread?.lastNotified || thread?.lastNotified < thread?.created)
        ) {
          tempData[thread.threadId] = latestMessage.created;
          newAnnouncements.push(thread);
        }
        if (latestMessage.created > thread?.lastVisited) {
          dataToBringBack.push(thread);
        }
      } catch (error) {
        console.log({ error });
      }
    }

    if (bringBack) {
      return dataToBringBack;
    }

    const updateThreadWithLastNotified = {
      ...threadActivity,
      createdThreads: (threadActivity?.createdThreads || [])?.map((item) => {
        if (tempData[item.threadId]) {
          return {
            ...item,
            lastNotified: tempData[item.threadId],
          };
        } else {
          return item;
        }
      }),
      mostVisitedThreads: (threadActivity?.mostVisitedThreads || [])?.map(
        (item) => {
          if (tempData[item.threadId]) {
            return {
              ...item,
              lastNotified: tempData[item.threadId],
            };
          } else {
            return item;
          }
        }
      ),
      recentThreads: (threadActivity?.recentThreads || [])?.map((item) => {
        if (tempData[item.threadId]) {
          return {
            ...item,
            lastNotified: tempData[item.threadId],
          };
        } else {
          return item;
        }
      }),
    };

    const wallet = await getSaveWallet();
    const address = wallet.address0;
    const dataString = JSON.stringify(updateThreadWithLastNotified);
    chrome.storage.local.set({ [`threadactivity-${address}`]: dataString });

    if (newAnnouncements.length > 0) {
      const notificationId = encodeURIComponent(
        'chat_notification_' +
          Date.now() +
          '_type=thread-post' +
          `_data=${JSON.stringify(newAnnouncements[0])}`
      );
      const isDisableNotifications =
        (await getUserSettings({ key: 'disable-push-notifications' })) || false;
      // `null`, not bare `return`: this function's result is posted back to the
      // caller by getThreadActivityCase, so it must not resolve to undefined.
      if (!notificationQueue.isSessionCurrent(session)) return null;
      if (!isDisableNotifications) {
        // Check user settings to see if notifications are disabled
        const isDisableNotifications =
          (await getUserSettings({ key: 'disable-push-notifications' })) ||
          false;
        if (!notificationQueue.isSessionCurrent(session)) return null;

        if (!isDisableNotifications) {
          const title = 'New thread post!';
          const body = `New post in ${newAnnouncements[0]?.thread?.threadData?.title}`;

          // Create and show the notification
          const notification = new window.Notification(title, {
            body,
            icon: window.location.origin + '/qortal192.png',
            data: { id: notificationId },
          });

          // Handle notification click with specific actions based on `notificationId`
          notification.onclick = () => {
            handleNotificationClick(notificationId);
            notification.close(); // Clean up the notification on click
          };

          // Automatically close the notification after 5 seconds if it’s not clicked
          setTimeout(() => {
            notification.close();
          }, 10000); // Close after 5 seconds
        }
      }
    }
    const savedtimestampAfter = await getTimestampGroupAnnouncement();
    const targetOrigin = window.location.origin;

    window.postMessage(
      {
        action: 'SET_GROUP_ANNOUNCEMENTS',
        payload: savedtimestampAfter,
      },
      targetOrigin
    );
  } catch (error) {
    console.log(error);
  }
};

let notificationCheckInterval;

const createNotificationCheck = () => {
  // Check if an interval already exists before creating it
  if (!notificationCheckInterval) {
    notificationCheckInterval = setInterval(async () => {
      try {
        // This would replace the Chrome alarm callback
        const wallet = await getSaveWallet();
        const address = wallet?.address0;
        if (!address) return;

        checkActiveChatsForNotifications();
        checkNewMessages();
        checkThreads();
      } catch (error) {
        console.error('Error checking notifications:', error);
      }
    }, TIME_MINUTES_10_IN_MILLISECONDS);
  }
};

// Call this function when initializing your app or after user logs in (intervals are cleared on logout)
createNotificationCheck();

export function startNotificationCheck() {
  createNotificationCheck();
}
