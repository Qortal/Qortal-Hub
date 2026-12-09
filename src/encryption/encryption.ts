import {
  groupKeyFromEntry,
  isValidGroupKeyNumber,
  keyFingerprint,
  validGroupKeyEntries,
  type GroupKeyEntry,
} from '../../electron/src/reticulum-e2e';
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
import {
  BalanceReadFailedError,
  feeToAtomic,
  qortBalanceToAtomic,
} from '../transactions/paymentSafety.ts';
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

/**
 * A busy node (5xx, 408, 429) is worth another try: its answer becomes a
 * NodeAnswerError with the same text. Anything else isn't.
 */
const lookupFailed = (error: Error, response?: Response) =>
  response && isRetryableStatus(response.status)
    ? new NodeAnswerError(error.message, response.status)
    : error;

/**
 * The account's QORT balance in 1e-8 units, read from the node's answer (a
 * JSON number, 0 for an address that never held QORT) by the rule payments
 * use, `qortBalanceToAtomic`. A read that gives no balance (an error answer,
 * a page that isn't JSON, or JSON that isn't a balance) throws "Unable to
 * fetch balance", never that the wallet is empty, and the publish stops
 * before anything is signed. A network error (no answer at all, or one cut
 * off while it is read) goes on as it is, as the fee read's does, and the
 * video publisher tries again.
 */
async function getQortBalanceInfo(): Promise<bigint> {
  const wallet = await getSaveWallet();
  const address = wallet.address0;
  const validApi = await getBaseApi();
  const response = await fetch(validApi + '/addresses/balance/' + address);

  if (!response?.ok) {
    throw lookupFailed(new BalanceReadFailedError(), response);
  }
  const data = await response.json().catch((error: unknown) => {
    if (error instanceof TypeError) throw error;
    return undefined;
  });
  // Throws BalanceReadFailedError for anything that isn't a balance.
  return qortBalanceToAtomic(data);
}

/**
 * The ARBITRARY fee as QORT text, as getFee gives a payment's. Core answers it
 * as a whole number of 1e-8 units. An answer that isn't one (an error answer,
 * a page that isn't JSON, or JSON that isn't a fee: null, '' and [] included)
 * throws "Unable to get fee", never a fee of 0, and the publish stops before
 * anything is signed. A network error goes on as it is, as the balance read's
 * does.
 */
async function getArbitraryPublishFee() {
  const validApi = await getBaseApi();
  const timestamp = Date.now();
  const response = await fetch(
    `${validApi}/transactions/unitfee?txType=ARBITRARY&timestamp=${timestamp}`
  );

  if (!response?.ok) {
    throw lookupFailed(new Error('Unable to get fee'), response);
  }
  const fee = await response.json().catch((error: unknown) => {
    if (error instanceof TypeError) throw error;
    return undefined;
  });
  const units =
    typeof fee === 'number' || (typeof fee === 'string' && /^\d+$/.test(fee))
      ? Number(fee)
      : NaN;
  if (!Number.isSafeInteger(units) || units < 0) {
    throw new Error('Unable to get fee');
  }
  return (units / 1e8).toFixed(8);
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

const groupListUnreadable = () =>
  new Error(
    i18n.t('core:message.error.network_generic', {
      postProcess: 'capitalizeFirstChar',
    })
  );

/**
 * The group's member (or, with `onlyAdmins`, admin) addresses as Core lists
 * them. A failed or malformed answer throws: a key is never sealed for a
 * partial list.
 */
const getGroupMemberAddresses = async (
  validApi: string,
  groupId: number,
  onlyAdmins = false
): Promise<string[]> => {
  const response = await fetch(
    `${validApi}/groups/members/${groupId}?limit=0${onlyAdmins ? '&onlyAdmins=true' : ''}`
  );
  if (!response?.ok) throw groupListUnreadable();
  const groupData = await response.json();
  if (!Array.isArray(groupData?.members)) throw groupListUnreadable();
  const addresses: string[] = [];
  for (const member of groupData.members) {
    if (typeof member?.member === 'string' && member.member)
      addresses.push(member.member);
  }
  return [...new Set(addresses)];
};

const accountChanged = () =>
  new Error(
    i18n.t('question:message.error.account_changed', {
      postProcess: 'capitalizeFirstChar',
    })
  );

/**
 * The signed-in account's address, checked with Core to be an admin of the
 * group. Any admin may publish the group's keys; a failed check refuses, and
 * so does another account than `account` (the one that asked) signed in.
 * Answers the group's admin addresses.
 */
export const assertSignedInGroupAdmin = async (
  groupId: number,
  account?: string
): Promise<{ address: string; admins: string[] }> => {
  const wallet = await getSaveWallet();
  const address = wallet?.address0;
  if (typeof address !== 'string' || !address) {
    throw new Error(
      i18n.t('auth:message.error.fetch_user_account', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  }
  if (account && address !== account) throw accountChanged();
  const validApi = await getBaseApi();
  const admins = await getGroupMemberAddresses(validApi, groupId, true);
  if (!admins.includes(address)) {
    throw new Error(
      i18n.t('group:message.error.not_group_admin', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  }
  return { address, admins };
};

/** Each address with its public key, checked to derive that address. */
const getVerifiedPublicKeys = async (
  validApi: string,
  addresses: string[]
): Promise<{ address: string; publicKey: string }[]> =>
  Promise.all(
    addresses.map((address) =>
      requestQueueGetPublicKeys
        .enqueue(() => fetchVerifiedAccountPublicKey(validApi, address))
        .then((publicKey) => ({ address, publicKey: publicKey as string }))
    )
  );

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

const invalidKeyList = () =>
  new Error(
    i18n.t('auth:message.error.invalid_secret_key', {
      postProcess: 'capitalizeFirstChar',
    })
  );

const MAX_GROUP_KEY_NUMBER = 999_999_999;

/**
 * The key list to publish: the earlier keys and a new key numbered one above
 * the highest, listing the addresses it is sealed for. Earlier keys keep every
 * field (a 2024 `nonce` included) except their own `recipients`: only the
 * newest key's list is ever compared with the group, so carrying each earlier
 * list would grow the file by a member list on every update. The new entry
 * never has a `nonce` field. `previousData` null starts a list; an object must
 * hold at least one valid key.
 */
export const nextGroupKeyList = (
  previousData: unknown,
  recipients: string[]
): {
  keys: Record<string, GroupKeyEntry>;
  keyNumber: number;
  fingerprint: string;
  first: boolean;
} => {
  const first = previousData === null || previousData === undefined;
  const earlier: Record<string, GroupKeyEntry> = {};
  if (!first) {
    for (const [number, entry] of Object.entries(
      validGroupKeyEntries(previousData)
    )) {
      const { recipients: _recipients, ...kept } = entry;
      earlier[number] = kept as GroupKeyEntry;
    }
  }
  const numbers = Object.keys(earlier).map(Number);
  if (!first && numbers.length === 0) throw invalidKeyList();
  const keyNumber = (numbers.length ? Math.max(...numbers) : 0) + 1;
  if (keyNumber > MAX_GROUP_KEY_NUMBER || !isValidGroupKeyNumber(keyNumber))
    throw invalidKeyList();
  const { messageKey } = createSymmetricKeyAndNonce();
  const key = groupKeyFromEntry({ messageKey });
  if (!key) throw invalidKeyList();
  const fingerprint = keyFingerprint(key);
  key.fill(0);
  return {
    keys: {
      ...earlier,
      [keyNumber]: { messageKey, recipients: [...recipients] },
    },
    keyNumber,
    fingerprint,
    first,
  };
};

export type PublishedGroupKey = {
  data: any;
  /** Recipients other than the publisher (legacy notice count). */
  numberOfMembers: number;
  keyNumber: number;
  fingerprint: string;
  /** How many accounts the new key was sealed for. */
  memberCount: number;
  /** The addresses the new key was sealed for (its `recipients`). */
  recipients: string[];
  first: boolean;
};

/**
 * The signed-in account's registered name, which a key file is published
 * under: checked right after the admin check, before the member list is
 * read, so an admin without one is told so at once.
 */
const registeredNameForKeyFile = async (): Promise<string> => {
  const name = await getNameInfo();
  if (typeof name !== 'string' || name.length === 0)
    throw new Error(
      i18n.t('core:message.generic.name_publish', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  return name;
};

/**
 * Seals the key list and publishes it as `address`, the account checked to be
 * an admin: another account signed in meanwhile seals, signs and pays for
 * nothing.
 */
const sealAndPublishKeyList = async ({
  address,
  identifier,
  keys,
  publicKeys,
  registeredName,
}: {
  address: string;
  identifier: string;
  keys: Record<string, GroupKeyEntry>;
  publicKeys: string[];
  registeredName: string;
}) => {
  // Never a publish under no name (a path with an empty part).
  if (!registeredName)
    throw new Error(
      i18n.t('core:message.generic.name_publish', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  const data64 = await objectToBase64(keys);
  const { privateKey, publicKey: userPublicKey } = await getKeyPair();
  const wallet = await getSaveWallet().catch(() => null);
  if (wallet?.address0 !== address) throw accountChanged();
  const encryptedData = encryptDataGroup({
    data64,
    publicKeys,
    privateKey,
    userPublicKey,
  });
  if (!encryptedData) {
    throw new Error(
      i18n.t('auth:message.error.encrypt_content', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  }
  return publishData({
    data: encryptedData,
    file: encryptedData,
    identifier,
    registeredName,
    service: 'DOCUMENT_PRIVATE',
    uploadType: 'base64',
    withFee: true,
    // Signed with the key pair that sealed it, or not at all.
    beforeSigning: (signingKey: string) => {
      if (signingKey !== userPublicKey) throw accountChanged();
    },
  });
};

/**
 * Publishes the group key file (`symmetric-qchat-group-<id>`) with a new key
 * added to `previousData` (null for the group's first key), sealed for every
 * member Core lists. Only an admin of the group (checked with Core) may, and
 * only while `account` (the one that asked), when given, is signed in.
 */
export const encryptAndPublishSymmetricKeyGroupChat = async ({
  groupId,
  previousData,
  account,
}: {
  groupId: number;
  previousData: Object | null;
  account?: string;
}): Promise<PublishedGroupKey> => {
  try {
    const { address } = await assertSignedInGroupAdmin(groupId, account);
    const registeredName = await registeredNameForKeyFile();
    const validApi = await getBaseApi();
    const members = await getVerifiedPublicKeys(
      validApi,
      await getGroupMemberAddresses(validApi, groupId)
    );
    const recipients = [
      ...new Set([...members.map((member) => member.address), address]),
    ];
    const next = nextGroupKeyList(previousData, recipients);
    const data = await sealAndPublishKeyList({
      address,
      identifier: `symmetric-qchat-group-${groupId}`,
      keys: next.keys,
      publicKeys: members.map((member) => member.publicKey),
      registeredName,
    });
    return {
      data,
      numberOfMembers: members.length,
      keyNumber: next.keyNumber,
      fingerprint: next.fingerprint,
      memberCount: recipients.length,
      recipients,
      first: next.first,
    };
  } catch (error: any) {
    throw new Error(error.message);
  }
};

/**
 * Publishes the admin key file (`admins-symmetric-qchat-group-<id>`) with a
 * new key added to `previousData`, sealed for every admin Core lists, with or
 * without a registered name. Only an admin of the group may, and only while
 * `account`, when given, is signed in.
 */
export const encryptAndPublishSymmetricKeyGroupChatForAdmins = async ({
  groupId,
  previousData,
  account,
}: {
  groupId: number;
  previousData: Object | null;
  account?: string;
}): Promise<PublishedGroupKey> => {
  try {
    const { address, admins } = await assertSignedInGroupAdmin(
      groupId,
      account
    );
    const registeredName = await registeredNameForKeyFile();
    const validApi = await getBaseApi();
    const recipients = await getVerifiedPublicKeys(validApi, admins);
    const addresses = recipients.map((admin) => admin.address);
    const next = nextGroupKeyList(previousData, addresses);
    const data = await sealAndPublishKeyList({
      address,
      identifier: `admins-symmetric-qchat-group-${groupId}`,
      keys: next.keys,
      publicKeys: recipients.map((admin) => admin.publicKey),
      registeredName,
    });
    return {
      data,
      numberOfMembers: recipients.length,
      keyNumber: next.keyNumber,
      fingerprint: next.fingerprint,
      memberCount: recipients.length,
      recipients: addresses,
      first: next.first,
    };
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

  // Both in 1e-8 units, as a payment compares them.
  if (balance < feeToAtomic(fee)) {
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
