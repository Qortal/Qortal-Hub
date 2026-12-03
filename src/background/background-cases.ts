import nacl from '../encryption/nacl-fast';
import ed2curve from '../encryption/ed2curve';
import { Sha256 } from 'asmcrypto.js';
import {
  addDataPublishes,
  addEnteredQmailTimestamp,
  addTimestampEnterChat,
  addTimestampGroupAnnouncement,
  addTimestampMention,
  addUserSettings,
  banFromGroup,
  cancelBan,
  cancelInvitationToGroup,
  checkLocalFunc,
  checkNewMessages,
  checkThreads,
  createEndpoint,
  createGroup,
  decryptDirectFunc,
  decryptSingleForPublishes,
  decryptSingleFunc,
  decryptWallet,
  findUsableApi,
  getBaseApi,
  getApiKeyFromStorage,
  getBalanceInfo,
  getCustomNodesFromStorage,
  getDataPublishes,
  getEnteredQmailTimestamp,
  getGroupDataSingle,
  getKeyPair,
  getLTCBalance,
  getLastRef,
  getNameInfo,
  getTempPublish,
  getTimestampEnterChat,
  getTimestampGroupAnnouncement,
  getTimestampMention,
  getUserInfo,
  getUserSettings,
  handleActiveGroupDataFromSocket,
  inviteToGroup,
  joinGroup,
  kickFromGroup,
  leaveGroup,
  makeAdmin,
  markAllMemberGroupsRead,
  notifyAdminRegenerateSecretKey,
  pauseAllQueues,
  processTransactionVersion2,
  registerName,
  updateName,
  removeAdmin,
  resumeAllQueues,
  saveTempPublish,
  sendChatDirect,
  sendChatGroup,
  sendCoin,
  setGroupData,
  updateGroup,
  updateThreadActivity,
  walletVersion,
} from '../background/background.ts';
import {
  decryptGroupEncryption,
  encryptAndPublishSymmetricKeyGroupChat,
  encryptAndPublishSymmetricKeyGroupChatForAdmins,
  type PublishedGroupKey,
  publishGroupEncryptedResource,
  publishOnQDN,
} from '../encryption/encryption.ts';
import { sendLegacyGroupKeyNotices } from './groupKeyLegacyNotices';
import Base58 from '../encryption/Base58.ts';
import { encryptSingle } from '../qdn/encryption/group-encryption';
import { errorCode } from '../qdn/encryption/groupKeyFileErrors';
import { _createPoll, _voteOnPoll } from '../qortal/get.ts';
import { listNamePathSegment } from '../qortal/qappNodePaths';
import { paymentNotSentError } from '../transactions/paymentAnswer';
import { createTransaction } from '../transactions/transactions';
import { getData, storeData } from '../utils/chromeStorage';
import publicKeyToAddress from '../utils/generateWallet/publicKeyToAddress';
import { getWalletErrorMessage } from '../utils/walletErrorMessages.ts';
import { fetchGroupJoinRequestValidationRows } from './groupJoinRequestValidation';
import {
  assertAllowedPresenceSigningPayload,
  assertAllowedReticulumSigningPayload,
} from './reticulum-signing-policy';
import {
  bytesToBase64,
  conversationKey,
} from '../../electron/src/reticulum-e2e';
import {
  isValidQortalAddress,
  publicKeyBelongsToAddress,
} from '../encryption/addressKeyCheck';
import { reticulumDmConversationIdFor } from '../lib/reticulum/dmConversationId';

const QORTAL_PUBLIC_VALIDATION_NODE = 'https://ext-node.qortal.link';
const QORTAL_GROUP_VALIDATION_TIMEOUT_MS = 4_000;

function wipeTemporaryKeyPairSecrets(keyPair: unknown): void {
  if (!keyPair || typeof keyPair !== 'object') return;
  const record = keyPair as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (!/(private|seed)/iu.test(key)) continue;
    if (value instanceof Uint8Array) value.fill(0);
    else if (typeof value === 'string') record[key] = '';
    else record[key] = null;
  }
}

function isPublicValidationNode(apiUrl: string): boolean {
  return String(apiUrl || '')
    .toLowerCase()
    .includes('ext-node.qortal.link');
}

async function fetchGroupMemberValidationRows(
  apiUrl: string,
  groupId: number,
  addresses: string[]
): Promise<unknown> {
  const normalizedApiUrl = String(apiUrl || '').replace(/\/+$/u, '');
  if (!normalizedApiUrl) {
    throw new Error('Group member validation failed: missing API URL');
  }
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    QORTAL_GROUP_VALIDATION_TIMEOUT_MS
  );
  try {
    const response = await fetch(
      `${normalizedApiUrl}/groups/members/${groupId}/validate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(addresses),
        signal: controller.signal,
      }
    );
    if (!response.ok) {
      throw new Error(`Group member validation failed: ${response.status}`);
    }
    return await response.json();
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(
        `Group member validation timed out after ${QORTAL_GROUP_VALIDATION_TIMEOUT_MS} ms`
      );
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchGroupValidationRowsWithFallback(
  groupId: number,
  addresses: string[]
): Promise<unknown> {
  const validApi = await getBaseApi();
  try {
    return await fetchGroupMemberValidationRows(validApi, groupId, addresses);
  } catch (error) {
    if (isPublicValidationNode(validApi)) throw error;
    return fetchGroupMemberValidationRows(
      QORTAL_PUBLIC_VALIDATION_NODE,
      groupId,
      addresses
    );
  }
}

export function versionCase(request, event) {
  event.source.postMessage(
    {
      requestId: request.requestId,
      action: 'version',
      payload: { version: '1.0' },
      type: 'backgroundMessageResponse',
    },
    event.origin
  );
}

export async function getWalletInfoCase(request, event) {
  try {
    const response = await getKeyPair();

    try {
      const walletInfo = await getData('walletInfo').catch((error) => null);

      if (walletInfo) {
        event.source.postMessage(
          {
            requestId: request.requestId,
            action: 'getWalletInfo',
            payload: { walletInfo, hasKeyPair: true },
            type: 'backgroundMessageResponse',
          },
          event.origin
        );
      } else {
        event.source.postMessage(
          {
            requestId: request.requestId,
            action: 'getWalletInfo',
            error: 'No wallet info found', // TODO translate
            type: 'backgroundMessageResponse',
          },
          event.origin
        );
      }
    } catch (error) {
      event.source.postMessage(
        {
          requestId: request.requestId,
          action: 'getWalletInfo',
          error: 'No wallet info found',
          type: 'backgroundMessageResponse',
        },
        event.origin
      );
    }
  } catch (error) {
    try {
      const walletInfo = await getData('walletInfo').catch((error) => null);

      if (walletInfo) {
        event.source.postMessage(
          {
            requestId: request.requestId,
            action: 'getWalletInfo',
            payload: { walletInfo, hasKeyPair: false },
            type: 'backgroundMessageResponse',
          },
          event.origin
        );
      } else {
        event.source.postMessage(
          {
            requestId: request.requestId,
            action: 'getWalletInfo',
            error: 'Wallet not authenticated',
            type: 'backgroundMessageResponse',
          },
          event.origin
        );
      }
    } catch (error) {
      event.source.postMessage(
        {
          requestId: request.requestId,
          action: 'getWalletInfo',
          error: 'Wallet not authenticated',
          type: 'backgroundMessageResponse',
        },
        event.origin
      );
    }
  }
}

export async function validApiCase(request, event) {
  try {
    const usableApi = await findUsableApi();

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'validApi',
        payload: usableApi,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'validApi',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function validateGroupMembersCase(request, event) {
  try {
    const groupId = Number(request?.payload?.groupId);
    const addresses = Array.isArray(request?.payload?.addresses)
      ? request.payload.addresses
          .map((address) => (typeof address === 'string' ? address.trim() : ''))
          .filter(Boolean)
      : [];
    if (!Number.isInteger(groupId) || groupId <= 0 || addresses.length === 0) {
      throw new Error('Invalid groupId or addresses');
    }
    const result = await fetchGroupValidationRowsWithFallback(
      groupId,
      addresses
    );
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'validateGroupMembers',
        payload: Array.isArray(result) ? result : [],
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'validateGroupMembers',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function validateGroupJoinRequestsCase(request, event) {
  try {
    const groupId = Number(request?.payload?.groupId);
    const addresses = Array.isArray(request?.payload?.addresses)
      ? request.payload.addresses
          .map((address) => (typeof address === 'string' ? address.trim() : ''))
          .filter(Boolean)
      : [];
    if (!Number.isInteger(groupId) || groupId <= 0 || addresses.length === 0) {
      throw new Error('Invalid groupId or addresses');
    }
    // Like admin checks, this stays on the user's selected Core: an admin is
    // shown someone's note only when their own Core lists the request.
    const rows = await fetchGroupJoinRequestValidationRows(
      await getBaseApi(),
      groupId,
      addresses
    );
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'validateGroupJoinRequests',
        payload: rows,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'validateGroupJoinRequests',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function validateGroupAdminsCase(request, event) {
  try {
    const groupId = Number(request?.payload?.groupId);
    const addresses = Array.isArray(request?.payload?.addresses)
      ? request.payload.addresses
          .map((address) => (typeof address === 'string' ? address.trim() : ''))
          .filter(Boolean)
      : [];
    if (!Number.isInteger(groupId) || groupId <= 0 || addresses.length === 0) {
      throw new Error('Invalid groupId or addresses');
    }
    // Admin authority stays bound to the user's selected Core. Unlike ordinary
    // membership lookup, do not delegate this security decision to a fallback
    // node when the selected Core is unavailable.
    const validApi = await getBaseApi();
    const result = await fetchGroupMemberValidationRows(
      validApi,
      groupId,
      addresses
    );
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'validateGroupAdmins',
        payload: Array.isArray(result)
          ? result.map((item) => ({
              address: typeof item?.address === 'string' ? item.address : '',
              isAdmin: item?.isAdmin === true,
            }))
          : [],
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'validateGroupAdmins',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function nameCase(request, event) {
  try {
    const response = await getNameInfo();

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'name',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'name',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function userInfoCase(request, event) {
  try {
    const response = await getUserInfo();

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'userInfo',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'userInfo',
        error: 'User not authenticated',
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function decryptWalletCase(request, event) {
  try {
    const { password, wallet } = request.payload;
    const response = await decryptWallet({
      password,
      wallet,
      walletVersion: wallet?.version || walletVersion,
    });
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'decryptWallet',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'decryptWallet',
        error: getWalletErrorMessage(error),
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function balanceCase(request, event) {
  try {
    const response = await getBalanceInfo();

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'balance',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'balance',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}
export async function ltcBalanceCase(request, event) {
  try {
    const response = await getLTCBalance();

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'ltcBalance',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'ltcBalance',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function sendCoinCase(request, event) {
  try {
    const {
      receiver,
      password,
      amount,
      approvedFee,
      skipConfirmPassword = false,
    } = request.payload;
    // approvedFee: the fee shown in the confirmation; sendCoin refuses a
    // higher fee from the node.
    const { res } = await sendCoin(
      { receiver, password, amount, approvedFee },
      skipConfirmPassword === true
    );
    if (!res?.success) {
      const notSent = paymentNotSentError(res);
      event.source.postMessage(
        {
          requestId: request.requestId,
          action: 'sendCoin',
          error: notSent.message,
          ...(notSent.code ? { code: notSent.code } : {}),
          type: 'backgroundMessageResponse',
        },
        event.origin
      );
      return;
    }
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'sendCoin',
        payload: true,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'sendCoin',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function inviteToGroupCase(request, event) {
  try {
    const {
      groupId,
      qortalAddress,
      inviteTime,
      txGroupId = 0,
    } = request.payload;
    const response = await inviteToGroup({
      groupId,
      qortalAddress,
      inviteTime,
      txGroupId,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'inviteToGroup',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'inviteToGroup',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function saveTempPublishCase(request, event) {
  try {
    const { data, key } = request.payload;
    const response = await saveTempPublish({ data, key });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'saveTempPublish',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'saveTempPublish',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function getTempPublishCase(request, event) {
  try {
    const response = await getTempPublish();

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getTempPublish',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getTempPublish',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function createGroupCase(request, event) {
  try {
    const {
      groupName,
      groupDescription,
      groupType,
      groupApprovalThreshold,
      minBlock,
      maxBlock,
    } = request.payload;
    const response = await createGroup({
      groupName,
      groupDescription,
      groupType,
      groupApprovalThreshold,
      minBlock,
      maxBlock,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'createGroup',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'createGroup',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function updateGroupCase(request, event) {
  try {
    const {
      groupId,
      newOwner,
      newIsOpen,
      newDescription,
      newApprovalThreshold,
      newMinimumBlockDelay,
      newMaximumBlockDelay,
    } = request.payload;
    const response = await updateGroup({
      groupId,
      newOwner,
      newIsOpen,
      newDescription,
      newApprovalThreshold,
      newMinimumBlockDelay,
      newMaximumBlockDelay,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'updateGroup',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'updateGroup',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function cancelInvitationToGroupCase(request, event) {
  try {
    const { groupId, qortalAddress, txGroupId = 0 } = request.payload;
    const response = await cancelInvitationToGroup({
      groupId,
      qortalAddress,
      txGroupId,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'cancelInvitationToGroup',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'cancelInvitationToGroup',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function leaveGroupCase(request, event) {
  try {
    const { groupId } = request.payload;
    const response = await leaveGroup({ groupId });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'leaveGroup',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'leaveGroup',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function joinGroupCase(request, event) {
  try {
    const { groupId } = request.payload;
    const response = await joinGroup({ groupId });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'joinGroup',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'joinGroup',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function kickFromGroupCase(request, event) {
  try {
    const {
      groupId,
      qortalAddress,
      rBanReason,
      txGroupId = 0,
    } = request.payload;
    const response = await kickFromGroup({
      groupId,
      qortalAddress,
      rBanReason,
      txGroupId,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'kickFromGroup',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'kickFromGroup',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function banFromGroupCase(request, event) {
  try {
    const {
      groupId,
      qortalAddress,
      rBanReason,
      rBanTime,
      txGroupId = 0,
    } = request.payload;
    const response = await banFromGroup({
      groupId,
      qortalAddress,
      rBanReason,
      rBanTime,
      txGroupId,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'banFromGroup',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'banFromGroup',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function addDataPublishesCase(request, event) {
  try {
    const { data, groupId, type } = request.payload;
    const response = await addDataPublishes(data, groupId, type);

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'addDataPublishes',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'addDataPublishes',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function getDataPublishesCase(request, event) {
  try {
    const { groupId, type } = request.payload;
    const response = await getDataPublishes(groupId, type);

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getDataPublishes',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getDataPublishes',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}
export async function addUserSettingsCase(request, event) {
  try {
    const { keyValue } = request.payload;
    const response = await addUserSettings({ keyValue });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'addUserSettings',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'addUserSettings',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function getUserSettingsCase(request, event) {
  try {
    const { key } = request.payload;
    const response = await getUserSettings({ key });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getUserSettings',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getUserSettings',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function cancelBanCase(request, event) {
  try {
    const { groupId, qortalAddress, txGroupId = 0 } = request.payload;
    const response = await cancelBan({ groupId, qortalAddress, txGroupId });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'cancelBan',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'cancelBan',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function registerNameCase(request, event) {
  try {
    const { name } = request.payload;
    const response = await registerName({ name });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'registerName',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'registerName',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}
export async function updateNameCase(request, event) {
  try {
    const { newName, oldName, description } = request.payload;
    const response = await updateName({ newName, oldName, description });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'updateName',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'updateName',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}
export async function createPollCase(request, event) {
  try {
    const { pollName, pollDescription, pollOptions } = request.payload;
    const resCreatePoll = await _createPoll(
      {
        pollName,
        pollDescription,
        options: pollOptions,
      },
      true,
      true // skip permission
    );

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'registerName',
        payload: resCreatePoll,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'registerName',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}
export async function voteOnPollCase(request, event) {
  try {
    const res = await _voteOnPoll(request.payload, true, true);

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'registerName',
        payload: res,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'registerName',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function makeAdminCase(request, event) {
  try {
    const { groupId, qortalAddress, txGroupId = 0 } = request.payload;
    const response = await makeAdmin({ groupId, qortalAddress, txGroupId });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'makeAdmin',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'makeAdmin',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function removeAdminCase(request, event) {
  try {
    const { groupId, qortalAddress, txGroupId = 0 } = request.payload;
    const response = await removeAdmin({ groupId, qortalAddress, txGroupId });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'removeAdmin',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'removeAdmin',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function addTimestampEnterChatCase(request, event) {
  try {
    const { groupId, timestamp } = request.payload;
    const response = await addTimestampEnterChat({ groupId, timestamp });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'addTimestampEnterChat',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'addTimestampEnterChat',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function markAllMemberGroupsReadCase(request, event) {
  try {
    const { groupIds } = request.payload;
    const response = await markAllMemberGroupsRead(groupIds);

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'markAllMemberGroupsRead',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'markAllMemberGroupsRead',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function setLocalApiKeyNotElectronCase(localApiKey) {
  storeData('localApiKey', localApiKey);
}

export async function getLocalApiKeyNotElectronCase() {
  return await getData('localApiKey').catch((error) => null);
}

export async function setApiKeyCase(request, event) {
  try {
    const payload = request.payload;

    storeData('apiKey', payload);
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'setApiKey',
        payload: true,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'setApiKey',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}
export async function setCustomNodesCase(request, event) {
  try {
    const nodes = request.payload;
    if (window?.walletStorage) {
      await window.walletStorage.set('customNodes', nodes);
    } else {
      storeData('customNodes', nodes);
    }

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'setCustomNodes',
        payload: true,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'setCustomNodes',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function getApiKeyCase(request, event) {
  try {
    const response = await getApiKeyFromStorage();

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getApiKey',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getApiKey',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function getCustomNodesFromStorageCase(request, event) {
  try {
    const response = await getCustomNodesFromStorage();

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getCustomNodesFromStorage',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getCustomNodesFromStorage',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function notifyAdminRegenerateSecretKeyCase(request, event) {
  try {
    const { groupName, adminAddress } = request.payload;
    const response = await notifyAdminRegenerateSecretKey({
      groupName,
      adminAddress,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'notifyAdminRegenerateSecretKey',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'notifyAdminRegenerateSecretKey',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function addGroupNotificationTimestampCase(request, event) {
  try {
    const { groupId, timestamp } = request.payload;
    const response = await addTimestampGroupAnnouncement({
      groupId,
      timestamp,
      seenTimestamp: true,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'addGroupNotificationTimestamp',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'addGroupNotificationTimestamp',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}
export async function addEnteredQmailTimestampCase(request, event) {
  try {
    const response = await addEnteredQmailTimestamp();

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'addEnteredQmailTimestamp',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'addEnteredQmailTimestamp',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}
export async function getEnteredQmailTimestampCase(request, event) {
  try {
    const response = await getEnteredQmailTimestamp();

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getEnteredQmailTimestamp',
        payload: { timestamp: response },
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getEnteredQmailTimestamp',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function setGroupDataCase(request, event) {
  try {
    const { groupId, secretKeyData, secretKeyResource, admins } =
      request.payload;
    const response = await setGroupData({
      groupId,
      secretKeyData,
      secretKeyResource,
      admins,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'setGroupData',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'setGroupData',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function getGroupDataSingleCase(request, event) {
  try {
    const { groupId } = request.payload;
    const response = await getGroupDataSingle(groupId);

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getGroupDataSingle',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getGroupDataSingle',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function getTimestampEnterChatCase(request, event) {
  try {
    const response = await getTimestampEnterChat();

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getTimestampEnterChat',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getTimestampEnterChat',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function listActionsCase(request, event) {
  try {
    const { type, listName = '', items = [] } = request.payload;
    let responseData;

    if (type === 'get') {
      const url = await createEndpoint(
        `/lists/${listNamePathSegment(listName)}`
      );
      const response = await fetch(url);
      if (!response.ok) throw new Error('Failed to fetch');

      responseData = await response.json();
    } else if (type === 'remove') {
      const url = await createEndpoint(
        `/lists/${listNamePathSegment(listName)}`
      );
      const body = {
        items: items,
      };
      const bodyToString = JSON.stringify(body);
      const response = await fetch(url, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
        },
        body: bodyToString,
      });

      if (!response.ok) throw new Error('Failed to remove from list');
      let res;
      try {
        res = await response.clone().json();
      } catch (e) {
        res = await response.text();
      }
      responseData = res;
    } else if (type === 'add') {
      const url = await createEndpoint(
        `/lists/${listNamePathSegment(listName)}`
      );
      const body = {
        items: items,
      };
      const bodyToString = JSON.stringify(body);
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: bodyToString,
      });

      if (!response.ok) throw new Error('Failed to add to list');
      let res;
      try {
        res = await response.clone().json();
      } catch (e) {
        res = await response.text();
      }
      responseData = res;
    }

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'listActions',
        payload: responseData,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'listActions',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function getTimestampMentionCase(request, event) {
  try {
    const response = await getTimestampMention();

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getTimestampMention',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getTimestampMention',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function addTimestampMentionCase(request, event) {
  try {
    const { groupId, timestamp } = request.payload;
    const response = await addTimestampMention({ groupId, timestamp });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'addTimestampMention',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'addTimestampMention',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function getGroupNotificationTimestampCase(request, event) {
  try {
    const response = await getTimestampGroupAnnouncement();

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getGroupNotificationTimestamp',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getGroupNotificationTimestamp',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

/**
 * What a key publish answers the window: the publish's own answer, plus the
 * new key's number, fingerprint and recipient count (for the key notice), and
 * the addresses it was sealed for (an admin key update that leaves out a
 * removed admin keeps the group key asked for).
 */
const groupKeyPublishPayload = (published: PublishedGroupKey) => ({
  ...(published.data && typeof published.data === 'object'
    ? published.data
    : {}),
  groupKey: {
    keyNumber: published.keyNumber,
    fingerprint: published.fingerprint,
    memberCount: published.memberCount,
    recipients: published.recipients,
    first: published.first,
  },
});

/**
 * Publishes the group key file with a new key on `previousData` (the merged
 * key list, null for a first key). The window's word isn't trusted for who
 * may: the publish checks with Core that the signed-in account is an admin,
 * and that it is still the account that asked (`account`).
 */
export async function encryptAndPublishSymmetricKeyGroupChatCase(
  request,
  event
) {
  try {
    const { groupId, previousData, legacyNoticeKeys, account } =
      request.payload;
    const published = await encryptAndPublishSymmetricKeyGroupChat({
      groupId,
      previousData: previousData ?? null,
      account,
    });
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'encryptAndPublishSymmetricKeyGroupChat',
        payload: groupKeyPublishPayload(published),
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
    sendLegacyGroupKeyNotices(groupId, published, legacyNoticeKeys);
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'encryptAndPublishSymmetricKeyGroupChat',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

/** Publishes the admin key file, sealed for every admin Core lists. */
export async function encryptAndPublishSymmetricKeyGroupChatForAdminsCase(
  request,
  event
) {
  try {
    const { groupId, previousData, account } = request.payload;
    const published = await encryptAndPublishSymmetricKeyGroupChatForAdmins({
      groupId,
      previousData: previousData ?? null,
      account,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'encryptAndPublishSymmetricKeyGroupChatForAdmins',
        payload: groupKeyPublishPayload(published),
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'encryptAndPublishSymmetricKeyGroupChatForAdmins',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function publishGroupEncryptedResourceCase(request, event) {
  try {
    const { encryptedData, identifier } = request.payload;
    const response = await publishGroupEncryptedResource({
      encryptedData,
      identifier,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'publishGroupEncryptedResource',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'publishGroupEncryptedResource',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function publishOnQDNCase(request, event) {
  try {
    const {
      data,
      name = '',
      identifier,
      service,
      title,
      description,
      category,
      tag1,
      tag2,
      tag3,
      tag4,
      tag5,
      uploadType,
    } = request.payload;

    const response = await publishOnQDN({
      data,
      name,
      identifier,
      service,
      title,
      description,
      category,
      tag1,
      tag2,
      tag3,
      tag4,
      tag5,
      uploadType,
    });
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'publishOnQDN',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'publishOnQDN',
        error: error?.message || 'Unable to publish',
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function handleActiveGroupDataFromSocketCase(request, event) {
  try {
    const { groups, directs } = request.payload;
    const response = await handleActiveGroupDataFromSocket({ groups, directs });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'handleActiveGroupDataFromSocket',
        payload: true,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'handleActiveGroupDataFromSocket',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function getThreadActivityCase(request, event) {
  try {
    const response = await checkThreads(true);

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getThreadActivity',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getThreadActivity',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function updateThreadActivityCase(request, event) {
  try {
    const { threadId, qortalName, groupId, thread } = request.payload;
    const response = await updateThreadActivity({
      threadId,
      qortalName,
      groupId,
      thread,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'updateThreadActivity',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'updateThreadActivity',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function decryptGroupEncryptionCase(request, event) {
  try {
    const { data } = request.payload;
    const response = await decryptGroupEncryption({ data });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'decryptGroupEncryption',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    // The code tells "not in the key file" apart from other failures.
    const code = errorCode(error);
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'decryptGroupEncryption',
        error: error?.message,
        ...(code ? { code } : {}),
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function encryptSingleCase(request, event) {
  try {
    const { data, secretKeyObject, typeNumber } = request.payload;
    const response = await encryptSingle({
      data64: data,
      secretKeyObject,
      typeNumber,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'encryptSingle',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'encryptSingle',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function decryptSingleCase(request, event) {
  try {
    const { data, secretKeyObject, skipDecodeBase64 } = request.payload;

    const response = await decryptSingleFunc({
      messages: data,
      secretKeyObject,
      skipDecodeBase64,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'decryptSingle',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'decryptSingle',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function pauseAllQueuesCase(request, event) {
  try {
    await pauseAllQueues();

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'pauseAllQueues',
        payload: true,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'pauseAllQueues',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function resumeAllQueuesCase(request, event) {
  try {
    await resumeAllQueues();

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'resumeAllQueues',
        payload: true,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'resumeAllQueues',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function checkLocalCase(request, event) {
  try {
    const response = await checkLocalFunc();

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'pauseAllQueues',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'checkLocal',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function decryptSingleForPublishesCase(request, event) {
  try {
    const { data, secretKeyObject, skipDecodeBase64 } = request.payload;
    const response = await decryptSingleForPublishes({
      messages: data,
      secretKeyObject,
      skipDecodeBase64,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'decryptSingleForPublishes',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'decryptSingle',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function decryptDirectCase(request, event) {
  try {
    const { data, involvingAddress } = request.payload;
    const response = await decryptDirectFunc({
      messages: data,
      involvingAddress,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'decryptDirect',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'decryptDirect',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function sendChatGroupCase(request, event) {
  try {
    const {
      groupId,
      typeMessage = undefined,
      chatReference = undefined,
      messageText,
    } = request.payload;
    const response = await sendChatGroup({
      groupId,
      typeMessage,
      chatReference,
      messageText,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'sendChatGroup',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'sendChatGroup',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function sendChatDirectCase(request, event) {
  try {
    const {
      directTo,
      typeMessage = undefined,
      chatReference = undefined,
      messageText,
      publicKeyOfRecipient,
      address,
      otherData,
    } = request.payload;
    const response = await sendChatDirect({
      directTo,
      chatReference,
      messageText,
      typeMessage,
      publicKeyOfRecipient,
      address,
      otherData,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'sendChatDirect',
        payload: response,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'sendChatDirect',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function setupGroupWebsocketCase(request, event) {
  try {
    checkNewMessages();
    checkThreads();
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'sendChatDirect',
        payload: true,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'sendChatDirect',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function createRewardShareCase(request, event) {
  try {
    const { recipientPublicKey } = request.payload;
    const resKeyPair = await getKeyPair();
    const parsedData = resKeyPair;
    const uint8PrivateKey = Base58.decode(parsedData.privateKey);
    const uint8PublicKey = Base58.decode(parsedData.publicKey);
    const keyPair = {
      privateKey: uint8PrivateKey,
      publicKey: uint8PublicKey,
    };
    let lastRef = await getLastRef();

    const tx = await createTransaction(38, keyPair, {
      recipientPublicKey,
      percentageShare: 0,
      lastReference: lastRef,
    });

    const signedBytes = Base58.encode(tx.signedBytes);

    const res = await processTransactionVersion2(signedBytes);
    if (!res?.signature)
      throw new Error('Transaction was not able to be processed');
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'createRewardShare',
        payload: res,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'createRewardShare',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function removeRewardShareCase(request, event) {
  try {
    const { rewardShareKeyPairPublicKey, recipient, percentageShare } =
      request.payload;
    const resKeyPair = await getKeyPair();
    const parsedData = resKeyPair;
    const uint8PrivateKey = Base58.decode(parsedData.privateKey);
    const uint8PublicKey = Base58.decode(parsedData.publicKey);
    const keyPair = {
      privateKey: uint8PrivateKey,
      publicKey: uint8PublicKey,
    };
    let lastRef = await getLastRef();

    const tx = await createTransaction(381, keyPair, {
      rewardShareKeyPairPublicKey,
      recipient,
      percentageShare,
      lastReference: lastRef,
    });

    const signedBytes = Base58.encode(tx.signedBytes);
    const res = await processTransactionVersion2(signedBytes);

    if (!res?.signature)
      throw new Error('Transaction was not able to be processed');
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'removeRewardShare',
        payload: res,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'removeRewardShare',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

export async function getRewardSharePrivateKeyCase(request, event) {
  try {
    const { recipientPublicKey } = request.payload;
    const resKeyPair = await getKeyPair();
    const parsedData = resKeyPair;
    const uint8PrivateKey = Base58.decode(parsedData.privateKey);
    const uint8PublicKey = Base58.decode(parsedData.publicKey);
    const keyPair = {
      privateKey: uint8PrivateKey,
      publicKey: uint8PublicKey,
    };
    let lastRef = await getLastRef();

    const tx = await createTransaction(38, keyPair, {
      recipientPublicKey,
      percentageShare: 0,
      lastReference: lastRef,
    });

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getRewardSharePrivateKey',
        payload: tx?._base58RewardShareSeed,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'getRewardSharePrivateKey',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

/**
 * Signs a presence message payload using the authenticated user's Ed25519
 * private key. The renderer passes the fields to sign; this case canonicalises
 * them (sorted keys → JSON → UTF-8) and returns a Base58-encoded signature.
 *
 * Expected request.payload shape:
 *   { type, address, publicKey, sessionId, timestamp, clientVersion? }
 */
export async function signPresenceMessageCase(request, event) {
  let resKeyPair;
  let privateKeyBytes: Uint8Array | null = null;
  let messageBytes: Uint8Array | null = null;
  try {
    assertAllowedPresenceSigningPayload(request.payload);
    resKeyPair = await getKeyPair();
    privateKeyBytes = Base58.decode(resKeyPair.privateKey);

    // Build canonical signed data — keys sorted alphabetically, then
    // JSON-stringify and UTF-8 encode. Must match canonicalizeForSigning()
    // in electron/src/presence.ts exactly.
    const fields = request.payload as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(fields).sort()) {
      sorted[key] = fields[key];
    }
    messageBytes = new TextEncoder().encode(JSON.stringify(sorted));
    const signature = nacl.sign.detached(messageBytes, privateKeyBytes);
    const signatureBase58 = Base58.encode(signature);

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'signPresenceMessage',
        payload: { signature: signatureBase58 },
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'signPresenceMessage',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } finally {
    messageBytes?.fill(0);
    privateKeyBytes?.fill(0);
    wipeTemporaryKeyPairSecrets(resKeyPair);
  }
}

export async function getRelayGroupHintsCase(request, event) {
  let groups: number[] | null = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_000);
  try {
    const wallet = await getData<any>('walletInfo');
    const address = request.payload?.address;
    if (
      event.source !== window ||
      typeof address !== 'string' ||
      wallet?.address0 !== address
    )
      throw new Error('Account changed');
    const endpoint = await createEndpoint(
      `/groups/member/${encodeURIComponent(address)}`
    );
    const response = await fetch(endpoint, { signal: controller.signal });
    if (!response.ok || !response.body)
      throw new Error('Group hints unavailable');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let size = 0,
      text = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 262144) throw new Error('Group hints too large');
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    const rows = JSON.parse(text);
    if (
      !Array.isArray(rows) ||
      rows.length > 4096 ||
      rows.some(
        (row) =>
          !Number.isInteger(row?.groupId) ||
          row.groupId <= 0 ||
          row.groupId > 2147483647
      )
    )
      throw new Error('Invalid group hints');
    groups = [...new Set(rows.map((row) => row.groupId))];
  } catch {
    /* Hints are optional; the relay still verifies actual membership. */
  } finally {
    clearTimeout(timer);
  }
  event.source.postMessage(
    {
      requestId: request.requestId,
      action: 'getRelayGroupHints',
      payload: { groups },
      type: 'backgroundMessageResponse',
    },
    event.origin
  );
}

export async function signReticulumChatEventCase(request, event) {
  let resKeyPair;
  let privateKeyBytes: Uint8Array | null = null;
  let messageBytes: Uint8Array | null = null;
  try {
    if (
      request.payload?.type === 'masque-ticket-issue-v1' &&
      event.source !== window
    ) {
      throw new Error('Relay authorization is restricted to the Hub wallet');
    }
    assertAllowedReticulumSigningPayload(request.payload);
    resKeyPair = await getKeyPair();
    privateKeyBytes = Base58.decode(resKeyPair.privateKey);
    const publicKey = resKeyPair.publicKey;
    const authorAddress = publicKeyToAddress(Base58.decode(publicKey));
    const fields = {
      ...(request.payload || {}),
      authorAddress,
      authorPublicKey: publicKey,
    };
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(fields).sort()) {
      sorted[key] = fields[key];
    }
    messageBytes = new TextEncoder().encode(JSON.stringify(sorted));
    const signature = nacl.sign.detached(messageBytes, privateKeyBytes);

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'signReticulumChatEvent',
        payload: {
          authorAddress,
          authorPublicKey: publicKey,
          signature: Base58.encode(signature),
        },
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'signReticulumChatEvent',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } finally {
    messageBytes?.fill(0);
    privateKeyBytes?.fill(0);
    wipeTemporaryKeyPairSecrets(resKeyPair);
  }
}

type ReticulumDmKeyErrorCode =
  | 'bad_peer_key'
  | 'zero_shared'
  | 'no_account'
  | 'error';

class ReticulumDmKeyError extends Error {
  readonly code: ReticulumDmKeyErrorCode;

  constructor(code: ReticulumDmKeyErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * The key of a Reticulum DM conversation between the signed-in account and a
 * peer (docs/qchat-encryption.md, "Keys"): X25519 of the two accounts' keys
 * (both converted from Ed25519, as Core DMs do), then `conversationKey`.
 * Hub's own window only. A peer key that doesn't belong to the peer's address
 * and an all-zero X25519 result are refused. A self-DM uses the account's own
 * public key as the peer's.
 *
 * Answers `{ conversationId, key }` (key: base64 of 32 bytes), or an error
 * with a `code`: bad_peer_key, zero_shared, no_account or error.
 */
export async function deriveReticulumDmKeyCase(request, event) {
  let resKeyPair;
  let privateKeyBytes: Uint8Array | null = null;
  let curveSecretKey: Uint8Array | null = null;
  let sharedSecret: Uint8Array | null = null;
  let convKey: Uint8Array | null = null;
  // nacl-fast and Base58 are untyped modules.
  const naclApi = nacl as unknown as {
    scalarMult(n: Uint8Array, p: Uint8Array): Uint8Array;
  };
  const base58 = Base58 as unknown as { decode(value: string): Uint8Array };
  try {
    // Q-App and widget requests reach this listener from the window itself,
    // forwarded by Hub with isExtension and appInfo: never theirs.
    if (
      event.source !== window ||
      request?.isExtension === true ||
      (request?.appInfo !== undefined && request?.appInfo !== null)
    ) {
      throw new ReticulumDmKeyError(
        'error',
        'DM keys are restricted to the Hub window'
      );
    }
    const peerAddress =
      typeof request.payload?.peerAddress === 'string'
        ? request.payload.peerAddress.trim()
        : '';
    const peerPublicKey =
      typeof request.payload?.peerPublicKey === 'string'
        ? request.payload.peerPublicKey.trim()
        : '';
    if (
      !isValidQortalAddress(peerAddress) ||
      !publicKeyBelongsToAddress(peerPublicKey, peerAddress)
    ) {
      throw new ReticulumDmKeyError(
        'bad_peer_key',
        "The peer's public key doesn't belong to its address"
      );
    }
    try {
      resKeyPair = await getKeyPair();
    } catch {
      throw new ReticulumDmKeyError('no_account', 'No account is signed in');
    }
    privateKeyBytes = base58.decode(resKeyPair.privateKey);
    const ownAddress = String(
      publicKeyToAddress(base58.decode(resKeyPair.publicKey))
    );
    curveSecretKey = ed2curve.convertSecretKey(privateKeyBytes);
    const peerCurveKey = ed2curve.convertPublicKey(
      base58.decode(peerPublicKey)
    );
    if (!curveSecretKey || !peerCurveKey) {
      throw new ReticulumDmKeyError(
        'bad_peer_key',
        "The peer's public key can't be used"
      );
    }
    sharedSecret = naclApi.scalarMult(curveSecretKey, peerCurveKey);
    let bits = 0;
    for (const byte of sharedSecret) bits |= byte;
    if (bits === 0) {
      throw new ReticulumDmKeyError(
        'zero_shared',
        "The peer's public key gives no shared secret"
      );
    }
    const conversationId = await reticulumDmConversationIdFor(
      ownAddress,
      peerAddress
    );
    convKey = conversationKey(sharedSecret, conversationId);
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'deriveReticulumDmKey',
        payload: { conversationId, key: bytesToBase64(convKey) },
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source?.postMessage?.(
      {
        requestId: request.requestId,
        action: 'deriveReticulumDmKey',
        error: error instanceof Error ? error.message : 'DM key failed',
        code: error instanceof ReticulumDmKeyError ? error.code : 'error',
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } finally {
    convKey?.fill(0);
    sharedSecret?.fill(0);
    curveSecretKey?.fill(0);
    privateKeyBytes?.fill(0);
    wipeTemporaryKeyPairSecrets(resKeyPair);
  }
}

/**
 * Decrypts a nacl.box-encrypted payload using the local user's Curve25519
 * private key (derived from their Ed25519 key via ed2curve).
 *
 * Expected request.payload shape:
 *   { ephemeralPublicKey: string, nonce: string, ciphertext: string }
 *   — all Base64-encoded.
 *
 * Wire format matches distributeRoomKey in useGroupVoiceCall.ts:
 *   [ephemeralPK (32 bytes)] + [nonce (24 bytes)] + [ciphertext]
 */
export async function decryptBoxWithMyKeyCase(request, event) {
  let resKeyPair;
  let privateKeyBytes: Uint8Array | null = null;
  let myCurve25519SK: Uint8Array | null = null;
  let sharedKey: Uint8Array | null = null;
  let plaintext: Uint8Array | null = null;
  try {
    if (!request.payload || typeof request.payload !== 'object') {
      throw new Error('Invalid encrypted key payload');
    }
    const { ephemeralPublicKey, nonce, ciphertext } = request.payload;
    if (
      typeof ephemeralPublicKey !== 'string' ||
      typeof nonce !== 'string' ||
      typeof ciphertext !== 'string' ||
      ephemeralPublicKey.length > 128 ||
      nonce.length > 128 ||
      ciphertext.length > 64 * 1024
    ) {
      throw new Error('Invalid encrypted key payload');
    }
    resKeyPair = await getKeyPair();
    privateKeyBytes = Base58.decode(resKeyPair.privateKey);

    myCurve25519SK = ed2curve.convertSecretKey(privateKeyBytes);
    if (!myCurve25519SK) throw new Error('Unable to derive decryption key');
    const ephemeralPK = Uint8Array.from(atob(ephemeralPublicKey), (c) =>
      c.charCodeAt(0)
    );
    const nonceBytes = Uint8Array.from(atob(nonce), (c) => c.charCodeAt(0));
    const cipherBytes = Uint8Array.from(atob(ciphertext), (c) =>
      c.charCodeAt(0)
    );
    if (ephemeralPK.length !== 32 || nonceBytes.length !== 24) {
      throw new Error('Invalid encrypted key payload');
    }

    sharedKey = nacl.box.before(ephemeralPK, myCurve25519SK);
    plaintext = nacl.box.open.after(cipherBytes, nonceBytes, sharedKey);
    if (!plaintext) throw new Error('Decryption failed');

    const decryptedKey = btoa(String.fromCharCode(...plaintext));
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'decryptBoxWithMyKey',
        payload: { decryptedKey },
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'decryptBoxWithMyKey',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } finally {
    plaintext?.fill(0);
    sharedKey?.fill(0);
    myCurve25519SK?.fill(0);
    privateKeyBytes?.fill(0);
    wipeTemporaryKeyPairSecrets(resKeyPair);
  }
}

// ── Support Chat encryption ───────────────────────────────────────────────────
//
// One shared support keypair drives the encryption for the support chat.
//
// User side (no QORT, no core, no QDN required):
//   ECDH( userPrivKey,       SUPPORT_PUBLIC_KEY  ) → sharedSecret
//   Encrypt outgoing, decrypt incoming agent replies.
//
// Agent side (hard-coded key for testing; production: fetch from QDN group resource):
//   ECDH( SUPPORT_PRIVATE_KEY, userPublicKey ) → identical sharedSecret
//   Decrypt user messages, encrypt replies.
//
// SUPPORT_PUBLIC_KEY is baked into the app binary — key rotation = app update.
// SUPPORT_PRIVATE_KEY is kept out of the binary in production; see plan notes.

const SUPPORT_PUBLIC_KEY = 'Ecg4aNUYHonfGjC77BnJZ5dw3s6wYGoKUT2JXfMzQgtn';
const SUPPORT_PRIVATE_KEY =
  '2PJdmgbhkWu1zNuU3bk8jL3eTiAn3Fq9aPSqGHpq8uWE2SPLan1XdxMGvek9z6twwtG7iduQBNCc697pRff3emv6';

/**
 * Derives the 32-byte symmetric encryption key shared between the user and
 * the support team via ECDH (Ed25519→Curve25519) + SHA-256.
 * SHA-256 is applied to the raw Diffie-Hellman output to produce a proper
 * symmetric key, matching the pattern used elsewhere in the codebase.
 */
function deriveSupportSharedKey(
  privateKeyBytes: Uint8Array,
  publicKeyBytes: Uint8Array
): Uint8Array {
  const convertedPrivKey = ed2curve.convertSecretKey(privateKeyBytes);
  const convertedPubKey = ed2curve.convertPublicKey(publicKeyBytes);
  const rawSecret = new Uint8Array(32);
  nacl.lowlevel.crypto_scalarmult(rawSecret, convertedPrivKey, convertedPubKey);
  return new Sha256().process(rawSecret).finish().result as Uint8Array;
}

/**
 * Encodes a Uint8Array to a Base64 string without using spread (safe for large arrays).
 */
function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Encrypts a plaintext string for the support channel.
 *
 * User mode (isAgent not set):
 *   sharedKey = ECDH( userPrivKey, SUPPORT_PUBLIC_KEY )
 *
 * Agent mode (isAgent: true AND recipientPublicKey provided):
 *   sharedKey = ECDH( SUPPORT_PRIVATE_KEY, recipientPublicKey )
 *
 * Wire format: base64( nonce[24] || nacl.secretbox_ciphertext )
 *
 * Expected request.payload: { text: string, isAgent?: boolean, recipientPublicKey?: string }
 */
export async function encryptSupportMessageCase(request, event) {
  try {
    const { text, isAgent, recipientPublicKey } = request.payload as {
      text: string;
      isAgent?: boolean;
      recipientPublicKey?: string;
    };

    let encKey: Uint8Array;

    if (isAgent && recipientPublicKey) {
      // Agent mode: encrypt using the shared support private key.
      const supportPrivBytes = Base58.decode(SUPPORT_PRIVATE_KEY);
      const recipientPubBytes = Base58.decode(recipientPublicKey);
      encKey = deriveSupportSharedKey(supportPrivBytes, recipientPubBytes);
    } else {
      // User mode: encrypt using the user's own key pair + the hard-coded
      // support public key. No core, QDN, or QORT required.
      const resKeyPair = await getKeyPair();
      const userPrivBytes = Base58.decode(resKeyPair.privateKey);
      const supportPubBytes = Base58.decode(SUPPORT_PUBLIC_KEY);
      encKey = deriveSupportSharedKey(userPrivBytes, supportPubBytes);
    }

    const textBytes = new TextEncoder().encode(text);
    const nonce = nacl.randomBytes(24);
    const ciphertext = nacl.secretbox(textBytes, nonce, encKey);

    const combined = new Uint8Array(24 + ciphertext.length);
    combined.set(nonce, 0);
    combined.set(ciphertext, 24);
    const encryptedData = uint8ToBase64(combined);

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'encryptSupportMessage',
        payload: { encryptedData },
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'encryptSupportMessage',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

/**
 * Decrypts a support-channel ciphertext.
 *
 * User mode (isAgent not set):
 *   sharedKey = ECDH( userPrivKey, SUPPORT_PUBLIC_KEY )
 *   senderPublicKey is ignored — the shared secret does not depend on who sent.
 *
 * Agent mode (isAgent: true):
 *   sharedKey = ECDH( SUPPORT_PRIVATE_KEY, senderPublicKey )
 *   senderPublicKey must be the user's Base58 Ed25519 public key.
 *
 * Expected request.payload: { encryptedData: string, senderPublicKey: string, isAgent?: boolean }
 */
export async function decryptSupportMessageCase(request, event) {
  try {
    const { encryptedData, senderPublicKey, isAgent } = request.payload as {
      encryptedData: string;
      senderPublicKey: string;
      isAgent?: boolean;
    };

    let encKey: Uint8Array;

    if (isAgent) {
      // Agent mode: derive key using the shared support private key and the
      // sender's (user's) public key from the message.
      const supportPrivBytes = Base58.decode(SUPPORT_PRIVATE_KEY);
      const senderPubBytes = Base58.decode(senderPublicKey);
      encKey = deriveSupportSharedKey(supportPrivBytes, senderPubBytes);
    } else {
      // User mode: derive key using the user's own private key and the
      // hard-coded support public key.
      const resKeyPair = await getKeyPair();
      const userPrivBytes = Base58.decode(resKeyPair.privateKey);
      const supportPubBytes = Base58.decode(SUPPORT_PUBLIC_KEY);
      encKey = deriveSupportSharedKey(userPrivBytes, supportPubBytes);
    }

    // Base64-decode the wire format: nonce[0:24] || ciphertext[24:]
    const decoded = atob(encryptedData);
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i++) {
      bytes[i] = decoded.charCodeAt(i);
    }

    const nonce = bytes.slice(0, 24);
    const ciphertext = bytes.slice(24);

    const decryptedBytes = nacl.secretbox.open(ciphertext, nonce, encKey);
    if (!decryptedBytes) {
      throw new Error('Decryption failed: authentication tag mismatch');
    }

    const decryptedText = new TextDecoder().decode(decryptedBytes);

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'decryptSupportMessage',
        payload: { decryptedText },
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'decryptSupportMessage',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

// ── Support Chat attachment encryption ────────────────────────────────────────
//
// Same ECDH key-derivation and nacl.secretbox scheme as the support message
// cases above, but operates on raw binary data (base64-encoded image bytes)
// rather than UTF-8 text.  This allows the same shared key to protect both
// text messages and image attachments without any key management overhead.

/**
 * Encrypts a raw image attachment for the support channel.
 *
 * User mode (isAgent not set):
 *   sharedKey = ECDH( userPrivKey, SUPPORT_PUBLIC_KEY )
 *
 * Agent mode (isAgent: true AND recipientPublicKey provided):
 *   sharedKey = ECDH( SUPPORT_PRIVATE_KEY, recipientPublicKey )
 *
 * Wire format: base64( nonce[24] || nacl.secretbox_ciphertext )
 *
 * Expected request.payload:
 *   { data: string (base64-encoded raw image bytes), isAgent?, recipientPublicKey? }
 *
 * Returns: { encryptedData: string (base64 ciphertext) }
 */
export async function encryptSupportAttachmentCase(request, event) {
  try {
    const { data, isAgent, recipientPublicKey } = request.payload as {
      data: string;
      isAgent?: boolean;
      recipientPublicKey?: string;
    };

    let encKey: Uint8Array;

    if (isAgent && recipientPublicKey) {
      const supportPrivBytes = Base58.decode(SUPPORT_PRIVATE_KEY);
      const recipientPubBytes = Base58.decode(recipientPublicKey);
      encKey = deriveSupportSharedKey(supportPrivBytes, recipientPubBytes);
    } else {
      const resKeyPair = await getKeyPair();
      const userPrivBytes = Base58.decode(resKeyPair.privateKey);
      const supportPubBytes = Base58.decode(SUPPORT_PUBLIC_KEY);
      encKey = deriveSupportSharedKey(userPrivBytes, supportPubBytes);
    }

    // Decode the base64 image bytes to raw bytes for encryption.
    const decoded = atob(data);
    const imageBytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i++) {
      imageBytes[i] = decoded.charCodeAt(i);
    }

    const nonce = nacl.randomBytes(24);
    const ciphertext = nacl.secretbox(imageBytes, nonce, encKey);

    const combined = new Uint8Array(24 + ciphertext.length);
    combined.set(nonce, 0);
    combined.set(ciphertext, 24);
    const encryptedData = uint8ToBase64(combined);

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'encryptSupportAttachment',
        payload: { encryptedData },
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'encryptSupportAttachment',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}

/**
 * Decrypts an encrypted support-channel attachment.
 *
 * User mode (isAgent not set):
 *   sharedKey = ECDH( userPrivKey, SUPPORT_PUBLIC_KEY )
 *
 * Agent mode (isAgent: true):
 *   sharedKey = ECDH( SUPPORT_PRIVATE_KEY, senderPublicKey )
 *
 * Expected request.payload:
 *   { data: string (base64 ciphertext), senderPublicKey: string, isAgent?: boolean }
 *
 * Returns: { decryptedData: string (base64-encoded raw image bytes) }
 */
export async function decryptSupportAttachmentCase(request, event) {
  try {
    const { data, senderPublicKey, isAgent } = request.payload as {
      data: string;
      senderPublicKey: string;
      isAgent?: boolean;
    };

    let encKey: Uint8Array;

    if (isAgent) {
      const supportPrivBytes = Base58.decode(SUPPORT_PRIVATE_KEY);
      const senderPubBytes = Base58.decode(senderPublicKey);
      encKey = deriveSupportSharedKey(supportPrivBytes, senderPubBytes);
    } else {
      const resKeyPair = await getKeyPair();
      const userPrivBytes = Base58.decode(resKeyPair.privateKey);
      const supportPubBytes = Base58.decode(SUPPORT_PUBLIC_KEY);
      encKey = deriveSupportSharedKey(userPrivBytes, supportPubBytes);
    }

    // Decode wire format: nonce[0:24] || ciphertext[24:]
    const decoded = atob(data);
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i++) {
      bytes[i] = decoded.charCodeAt(i);
    }

    const nonce = bytes.slice(0, 24);
    const ciphertext = bytes.slice(24);

    const decryptedBytes = nacl.secretbox.open(ciphertext, nonce, encKey);
    if (!decryptedBytes) {
      throw new Error('Decryption failed: authentication tag mismatch');
    }

    // Return decrypted image bytes as base64 so the renderer can build a data URI.
    const decryptedData = uint8ToBase64(decryptedBytes);

    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'decryptSupportAttachment',
        payload: { decryptedData },
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  } catch (error) {
    event.source.postMessage(
      {
        requestId: request.requestId,
        action: 'decryptSupportAttachment',
        error: error?.message,
        type: 'backgroundMessageResponse',
      },
      event.origin
    );
  }
}
