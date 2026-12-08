import { getBaseApi } from '../background/background.ts';
import i18n from '../i18n/i18n.ts';
import {
  createSymmetricKeyAndNonce,
  decryptGroupData,
  encryptDataGroup,
  objectToBase64,
} from '../qdn/encryption/group-encryption.ts';
import { errorCode } from '../qdn/encryption/groupKeyFileErrors.ts';
import {
  isRetryableStatus,
  NodeAnswerError,
} from '../qdn/publish/nodeAnswer.ts';
import { publishData } from '../qdn/publish/publish.ts';
import { getData } from '../utils/chromeStorage.ts';
import { RequestQueueWithPromise } from '../utils/queue/queue.ts';
import {
  assertPublicKeyForAddress,
  isValidQortalAddress,
  PublicKeyMismatchError,
} from './addressKeyCheck.ts';

export const requestQueueGetPublicKeys = new RequestQueueWithPromise(10);

async function getSaveWallet() {
  const res = await getData<any>('walletInfo').catch(() => null);

  if (res) {
    return res;
  } else {
    throw new Error('No wallet saved'); // TODO translate
  }
}

export async function getNameInfo() {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const validApi = await getBaseApi();
  const response = await fetch(validApi + '/names/primary/' + address);
  const nameData = await response.json();
  if (nameData?.name) {
    return nameData?.name;
  } else {
    return '';
  }
}

export async function getAllUserNames() {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const validApi = await getBaseApi();
  const response = await fetch(validApi + '/names/address/' + address);
  const nameData = await response.json();
  return nameData.map((item) => item.name);
}

/** A busy node (5xx, 408, 429) is worth another try; anything else isn't. */
const lookupFailed = (message: string, response?: Response) =>
  response && isRetryableStatus(response.status)
    ? new NodeAnswerError(message, response.status)
    : new Error(message);

async function getQortBalanceInfo() {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const validApi = await getBaseApi();
  const response = await fetch(validApi + '/addresses/balance/' + address);

  if (!response?.ok) throw lookupFailed('0 QORT in your balance', response);
  return await response.json();
}

async function getArbitraryPublishFee() {
  const validApi = await getBaseApi();
  const timestamp = Date.now();
  const response = await fetch(
    `${validApi}/transactions/unitfee?txType=ARBITRARY&timestamp=${timestamp}`
  );

  if (!response?.ok) throw lookupFailed('Unable to get fee', response);
  const fee = await response.json();
  return Number(fee) / 1e8;
}

async function getKeyPair() {
  const res = await getData<any>('keyPair').catch(() => null);
  if (res) {
    return res;
  } else {
    throw new Error('Wallet not authenticated');
  }
}

/**
 * The public key of `address` from the node's account record, checked to
 * derive that address. A group key is encrypted to every key returned here, so
 * a missing key, another account's key or a malformed address throws, and
 * nothing is encrypted or published.
 */
export const fetchVerifiedAccountPublicKey = async (
  validApi: string,
  address: unknown
): Promise<string> => {
  if (!isValidQortalAddress(address)) {
    throw new PublicKeyMismatchError(address);
  }
  const resAddress = await fetch(`${validApi}/addresses/${address}`);
  const resData = await resAddress.json();
  return assertPublicKeyForAddress(resData?.publicKey, address);
};

const getPublicKeys = async (groupNumber: number) => {
  const validApi = await getBaseApi();
  const response = await fetch(
    `${validApi}/groups/members/${groupNumber}?limit=0`
  );
  const groupData = await response.json();

  if (groupData && Array.isArray(groupData.members)) {
    // Use the request queue for fetching public keys
    const memberPromises = groupData.members
      .filter((member) => member.member)
      .map((member) =>
        requestQueueGetPublicKeys.enqueue(() =>
          fetchVerifiedAccountPublicKey(validApi, member.member)
        )
      );

    const members = await Promise.all(memberPromises);
    return members;
  }

  return [];
};

export const getPublicKeysByAddress = async (admins: string[]) => {
  const validApi = await getBaseApi();

  if (Array.isArray(admins)) {
    // Use the request queue to limit concurrent fetches
    const memberPromises = admins
      .filter((address) => address) // Ensure the address is valid
      .map((address) =>
        requestQueueGetPublicKeys.enqueue(() =>
          fetchVerifiedAccountPublicKey(validApi, address)
        )
      );

    const members = await Promise.all(memberPromises);
    return members;
  }

  return []; // Return empty array if admins is not an array
};

export const encryptAndPublishSymmetricKeyGroupChat = async ({
  groupId,
  previousData,
  addKey = true,
}: {
  groupId: number;
  previousData: Object;
  addKey?: boolean;
}) => {
  try {
    let shouldAddKey = addKey || false;
    let highestKey = 0;
    if (previousData) {
      highestKey = Math.max(
        ...Object.keys(previousData || {})
          .filter((item) => !isNaN(+item))
          .map(Number)
      );
    }

    if (!previousData) {
      shouldAddKey = true;
    }

    const resKeyPair = await getKeyPair();
    const parsedData = resKeyPair;
    const privateKey = parsedData.privateKey;
    const userPublicKey = parsedData.publicKey;
    const groupmemberPublicKeys = await getPublicKeys(groupId);
    const symmetricKey = createSymmetricKeyAndNonce();
    const nextNumber = highestKey + 1;
    const objectToSave = shouldAddKey
      ? {
          ...(previousData || {}),
          [nextNumber]: symmetricKey,
        }
      : previousData;

    const symmetricKeyAndNonceBase64 = await objectToBase64(objectToSave);

    const encryptedData = encryptDataGroup({
      data64: symmetricKeyAndNonceBase64,
      publicKeys: groupmemberPublicKeys,
      privateKey,
      userPublicKey,
    });
    if (encryptedData) {
      const registeredName = await getNameInfo();
      const data = await publishData({
        data: encryptedData,
        file: encryptedData,
        identifier: `symmetric-qchat-group-${groupId}`,
        registeredName,
        service: 'DOCUMENT_PRIVATE',
        uploadType: 'base64',
        withFee: true,
      });
      return {
        data,
        numberOfMembers: groupmemberPublicKeys.length,
      };
    } else {
      throw new Error(
        i18n.t('auth:message.error.encrypt_content', {
          postProcess: 'capitalizeFirstChar',
        })
      );
    }
  } catch (error: any) {
    throw new Error(error.message);
  }
};

export const encryptAndPublishSymmetricKeyGroupChatForAdmins = async ({
  groupId,
  previousData,
  admins,
}: {
  groupId: number;
  previousData: Object;
}) => {
  try {
    let highestKey = 0;
    if (previousData) {
      highestKey = Math.max(
        ...Object.keys(previousData || {})
          .filter((item) => !isNaN(+item))
          .map(Number)
      );
    }

    const resKeyPair = await getKeyPair();
    const parsedData = resKeyPair;
    const privateKey = parsedData.privateKey;
    const userPublicKey = parsedData.publicKey;
    const groupmemberPublicKeys = await getPublicKeysByAddress(
      admins.map((admin) => admin.address)
    );

    const symmetricKey = createSymmetricKeyAndNonce();
    const nextNumber = highestKey + 1;
    const objectToSave = {
      ...previousData,
      [nextNumber]: symmetricKey,
    };

    const symmetricKeyAndNonceBase64 = await objectToBase64(objectToSave);

    const encryptedData = encryptDataGroup({
      data64: symmetricKeyAndNonceBase64,
      publicKeys: groupmemberPublicKeys,
      privateKey,
      userPublicKey,
    });
    if (encryptedData) {
      const registeredName = await getNameInfo();
      const data = await publishData({
        data: encryptedData,
        file: encryptedData,
        identifier: `admins-symmetric-qchat-group-${groupId}`,
        registeredName,
        service: 'DOCUMENT_PRIVATE',
        uploadType: 'base64',
        withFee: true,
      });
      return {
        data,
        numberOfMembers: groupmemberPublicKeys.length,
      };
    } else {
      throw new Error(
        i18n.t('auth:message.error.encrypt_content', {
          postProcess: 'capitalizeFirstChar',
        })
      );
    }
  } catch (error: any) {
    throw new Error(error.message);
  }
};

export const publishGroupEncryptedResource = async ({
  encryptedData,
  identifier,
}) => {
  try {
    if (encryptedData && identifier) {
      const registeredName = await getNameInfo();
      if (!registeredName)
        throw new Error(
          i18n.t('core:message.generic.name_publish', {
            postProcess: 'capitalizeFirstChar',
          })
        );
      const data = await publishData({
        data: encryptedData,
        file: encryptedData,
        identifier,
        registeredName,
        service: 'DOCUMENT',
        uploadType: 'base64',
        withFee: true,
      });
      return data;
    } else {
      throw new Error(
        i18n.t('auth:message.error.encrypt_content', {
          postProcess: 'capitalizeFirstChar',
        })
      );
    }
  } catch (error: any) {
    throw new Error(error.message);
  }
};

export const publishOnQDN = async ({
  category,
  data,
  description,
  filename,
  identifier,
  name,
  onProgress,
  service,
  signal,
  tag1,
  tag2,
  tag3,
  tag4,
  tag5,
  title,
  uploadType = 'base64',
}: {
  category?: string;
  data: unknown;
  description?: string;
  /** The file name the node stores the resource under. */
  filename?: string;
  identifier?: string;
  name?: string;
  /** Upload progress: chunks sent so far, of all. */
  onProgress?: (done: number, total: number) => void;
  service: string;
  /** Stops the publish between chunks and before it's signed. */
  signal?: AbortSignal;
  tag1?: string;
  tag2?: string;
  tag3?: string;
  tag4?: string;
  tag5?: string;
  title?: string;
  uploadType?: 'base64' | 'file' | 'zip';
}) => {
  const [balance, fee] = await Promise.all([
    getQortBalanceInfo(),
    getArbitraryPublishFee(),
  ]);

  if (+balance < fee) {
    throw new Error(
      i18n.t('question:message.error.insufficient_balance_qort', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  }

  if (data && service) {
    const registeredName = name || (await getNameInfo());
    if (!registeredName)
      throw new Error(
        i18n.t('core:message.generic.name_publish', {
          postProcess: 'capitalizeFirstChar',
        })
      );

    const res = await publishData({
      registeredName,
      data,
      file: data,
      filename,
      service,
      identifier,
      uploadType,
      withFee: true,
      title,
      description,
      category,
      onProgress,
      signal,
      tag1,
      tag2,
      tag3,
      tag4,
      tag5,
    });
    return res;
  } else {
    throw new Error('Cannot publish content');
  }
};

export function uint8ArrayToBase64(uint8Array: any) {
  const length = uint8Array.length;
  let binaryString = '';
  const chunkSize = 1024 * 1024; // Process 1MB at a time
  for (let i = 0; i < length; i += chunkSize) {
    const chunkEnd = Math.min(i + chunkSize, length);
    const chunk = uint8Array.subarray(i, chunkEnd);

    // @ts-ignore
    binaryString += Array.from(chunk, (byte) => String.fromCharCode(byte)).join(
      ''
    );
  }
  return btoa(binaryString);
}

export function base64ToUint8Array(base64: string) {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);

  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }

  return bytes;
}

export const decryptGroupEncryption = async ({ data }: { data: string }) => {
  try {
    const resKeyPair = await getKeyPair();
    const parsedData = resKeyPair;
    const privateKey = parsedData.privateKey;
    const encryptedData = decryptGroupData(data, privateKey);
    return {
      data: uint8ArrayToBase64(encryptedData.decryptedData),
      count: encryptedData.count,
    };
  } catch (error: any) {
    // Keep a typed error's code (the account not in the key file).
    const rethrown = new Error(error.message) as Error & { code?: string };
    const code = errorCode(error);
    if (code) rethrown.code = code;
    throw rethrown;
  }
};

export function uint8ArrayToObject(uint8Array: any) {
  // Decode the byte array using TextDecoder
  const decoder = new TextDecoder();
  const jsonString = decoder.decode(uint8Array);
  // Convert the JSON string back into an object
  return JSON.parse(jsonString);
}
