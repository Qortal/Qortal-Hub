// @ts-nocheck

import { mergeChatPayloadUnderTransaction } from '../../utils/chatPayloadMerge';
import Base58 from '../../encryption/Base58';
import ed2curve from '../../encryption/ed2curve';
import nacl from '../../encryption/nacl-fast';
import i18n from '../../i18n/i18n';
import { notInKeyFileError } from './groupKeyFileErrors';

export function base64ToUint8Array(base64: string) {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

export function uint8ArrayToBase64(uint8Array: any) {
  const length = uint8Array.length;
  let binaryString = '';
  const chunkSize = 1024 * 1024; // Process 1MB at a time
  for (let i = 0; i < length; i += chunkSize) {
    const chunkEnd = Math.min(i + chunkSize, length);
    const chunk = uint8Array.subarray(i, chunkEnd);
    binaryString += Array.from(chunk, (byte) => String.fromCharCode(byte)).join(
      ''
    );
  }
  return btoa(binaryString);
}

export function objectToBase64(obj: Object) {
  // Step 1: Convert the object to a JSON string
  const jsonString = JSON.stringify(obj);
  // Step 2: Create a Blob from the JSON string
  const blob = new Blob([jsonString], { type: 'application/json' });
  // Step 3: Create a FileReader to read the Blob as a base64-encoded string
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === 'string') {
        // Remove 'data:application/json;base64,' prefix
        const base64 = reader.result.replace(
          'data:application/json;base64,',
          ''
        );
        resolve(base64);
      } else {
        reject(
          new Error(
            i18n.t('auth:message.error.read_blob_base64', {
              postProcess: 'capitalizeFirstChar',
            })
          )
        );
      }
    };
    reader.onerror = () => {
      reject(reader.error);
    };
    reader.readAsDataURL(blob);
  });
}

// Function to create a symmetric key and nonce
export const createSymmetricKeyAndNonce = () => {
  const messageKey = new Uint8Array(32); // 32 bytes for the symmetric key
  crypto.getRandomValues(messageKey);

  return { messageKey: uint8ArrayToBase64(messageKey) };
};

export const encryptDataGroup = ({
  data64,
  publicKeys,
  privateKey,
  userPublicKey,
  customSymmetricKey,
}: any) => {
  const combinedPublicKeys = [...publicKeys, userPublicKey];
  const decodedPrivateKey = Base58.decode(privateKey);
  const publicKeysDuplicateFree = [...new Set(combinedPublicKeys)];
  const Uint8ArrayData = base64ToUint8Array(data64);

  if (!(Uint8ArrayData instanceof Uint8Array)) {
    throw new Error(
      i18n.t('auth:message.error.invalid_uint8', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  }
  try {
    // Generate a random symmetric key for the message.

    let messageKey;
    if (customSymmetricKey) {
      messageKey = base64ToUint8Array(customSymmetricKey);
    } else {
      messageKey = new Uint8Array(32);
      crypto.getRandomValues(messageKey);
    }

    if (!messageKey)
      throw new Error(
        i18n.t('auth:message.error.create_simmetric_key', {
          postProcess: 'capitalizeFirstChar',
        })
      );
    const nonce = new Uint8Array(24);
    crypto.getRandomValues(nonce);
    // Encrypt the data with the symmetric key.
    const encryptedData = nacl.secretbox(Uint8ArrayData, nonce, messageKey);
    // Generate a keyNonce outside of the loop.
    const keyNonce = new Uint8Array(24);
    crypto.getRandomValues(keyNonce);
    // Encrypt the symmetric key for each recipient.
    const encryptedKeys = [];
    publicKeysDuplicateFree.forEach((recipientPublicKey) => {
      const publicKeyUnit8Array = Base58.decode(recipientPublicKey);
      const convertedPrivateKey = ed2curve.convertSecretKey(decodedPrivateKey);
      const convertedPublicKey = ed2curve.convertPublicKey(publicKeyUnit8Array);
      const sharedSecret = new Uint8Array(32);

      // the length of the sharedSecret will be 32 + 16
      // When you're encrypting data using nacl.secretbox, it's adding an authentication tag to the result, which is 16 bytes long. This tag is used for verifying the integrity and authenticity of the data when it is decrypted
      nacl.lowlevel.crypto_scalarmult(
        sharedSecret,
        convertedPrivateKey,
        convertedPublicKey
      );

      // Encrypt the symmetric key with the shared secret.
      const encryptedKey = nacl.secretbox(messageKey, keyNonce, sharedSecret);

      encryptedKeys.push(encryptedKey);
    });
    const str = 'qortalGroupEncryptedData';
    const strEncoder = new TextEncoder();
    const strUint8Array = strEncoder.encode(str);
    // Convert sender's public key to Uint8Array and add to the message
    const senderPublicKeyUint8Array = Base58.decode(userPublicKey);
    // Combine all data into a single Uint8Array.
    // Calculate size of combinedData
    let combinedDataSize =
      strUint8Array.length +
      nonce.length +
      keyNonce.length +
      senderPublicKeyUint8Array.length +
      encryptedData.length +
      4;
    let encryptedKeysSize = 0;
    encryptedKeys.forEach((key) => {
      encryptedKeysSize += key.length;
    });
    combinedDataSize += encryptedKeysSize;
    const combinedData = new Uint8Array(combinedDataSize);
    combinedData.set(strUint8Array);
    combinedData.set(nonce, strUint8Array.length);
    combinedData.set(keyNonce, strUint8Array.length + nonce.length);
    combinedData.set(
      senderPublicKeyUint8Array,
      strUint8Array.length + nonce.length + keyNonce.length
    );
    combinedData.set(
      encryptedData,
      strUint8Array.length +
        nonce.length +
        keyNonce.length +
        senderPublicKeyUint8Array.length
    );
    // Initialize offset for encryptedKeys
    let encryptedKeysOffset =
      strUint8Array.length +
      nonce.length +
      keyNonce.length +
      senderPublicKeyUint8Array.length +
      encryptedData.length;
    encryptedKeys.forEach((key) => {
      combinedData.set(key, encryptedKeysOffset);
      encryptedKeysOffset += key.length;
    });
    const countArray = new Uint8Array(
      new Uint32Array([publicKeysDuplicateFree.length]).buffer
    );
    combinedData.set(countArray, combinedData.length - 4);
    return uint8ArrayToBase64(combinedData);
  } catch (error) {
    console.log('error', error);
    throw new Error(
      i18n.t('question:message.error.encryption_failed', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  }
};

export const encryptSingle = async ({
  data64,
  secretKeyObject,
  typeNumber = 2,
}: any) => {
  // Find the highest key in the secretKeyObject
  const highestKey = Math.max(
    ...Object.keys(secretKeyObject)
      .filter((item) => !isNaN(+item))
      .map(Number)
  );
  const highestKeyObject = secretKeyObject[highestKey];

  // Convert data and keys from base64
  const Uint8ArrayData = base64ToUint8Array(data64);
  const messageKey = base64ToUint8Array(highestKeyObject.messageKey);

  if (!(Uint8ArrayData instanceof Uint8Array)) {
    throw new Error(
      i18n.t('auth:message.error.invalid_uint8', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  }

  let nonce, encryptedData, encryptedDataBase64, finalEncryptedData;

  // Convert type number to a fixed length of 3 digits
  const typeNumberStr = typeNumber.toString().padStart(3, '0');

  if (highestKeyObject.nonce) {
    // Old format: Use the nonce from secretKeyObject
    nonce = base64ToUint8Array(highestKeyObject.nonce);

    // Encrypt the data with the existing nonce and message key
    encryptedData = nacl.secretbox(Uint8ArrayData, nonce, messageKey);
    encryptedDataBase64 = uint8ArrayToBase64(encryptedData);

    // Concatenate the highest key, type number, and encrypted data (old format)
    const highestKeyStr = highestKey.toString().padStart(10, '0'); // Fixed length of 10 digits
    finalEncryptedData = btoa(highestKeyStr + encryptedDataBase64);
  } else {
    // New format: Generate a random nonce and embed it in the message
    nonce = new Uint8Array(24); // 24 bytes for the nonce
    crypto.getRandomValues(nonce);

    // Encrypt the data with the new nonce and message key
    encryptedData = nacl.secretbox(Uint8ArrayData, nonce, messageKey);
    encryptedDataBase64 = uint8ArrayToBase64(encryptedData);

    // Concatenate the highest key, type number, nonce, and encrypted data (new format)
    const highestKeyStr = highestKey.toString().padStart(10, '0'); // Fixed length of 10 digits

    const highestKeyBytes = new TextEncoder().encode(
      highestKeyStr.padStart(10, '0')
    );
    const typeNumberBytes = new TextEncoder().encode(
      typeNumberStr.padStart(3, '0')
    );

    // Step 3: Concatenate all binary
    const combinedBinary = new Uint8Array(
      highestKeyBytes.length +
        typeNumberBytes.length +
        nonce.length +
        encryptedData.length
    );
    //   finalEncryptedData = btoa(highestKeyStr) + btoa(typeNumberStr) + nonceBase64 + encryptedDataBase64;
    combinedBinary.set(highestKeyBytes, 0);
    combinedBinary.set(typeNumberBytes, highestKeyBytes.length);
    combinedBinary.set(nonce, highestKeyBytes.length + typeNumberBytes.length);
    combinedBinary.set(
      encryptedData,
      highestKeyBytes.length + typeNumberBytes.length + nonce.length
    );

    // Step 4: Base64 encode once
    finalEncryptedData = uint8ArrayToBase64(combinedBinary);
  }

  return finalEncryptedData;
};

export const decodeBase64ForUIChatMessages = (messages) => {
  const msgs = [];
  for (const msg of messages) {
    try {
      const decoded = atob(msg?.data);
      const parseDecoded = JSON.parse(decodeURIComponent(escape(decoded)));

      msgs.push(mergeChatPayloadUnderTransaction(msg, parseDecoded));
    } catch (error) {
      console.log(error);
    }
  }
  return msgs;
};

export const decryptSingle = async ({
  data64,
  secretKeyObject,
  skipDecodeBase64,
}: any) => {
  // First, decode the base64-encoded input (if skipDecodeBase64 is not set)
  const decodedData = skipDecodeBase64 ? data64 : atob(data64);

  if (secretKeyObject) {
    // Then, decode it again for the specific format (if double encoding is used)
    const decodeForNumber = atob(decodedData);

    // Extract the key (assuming it's always the first 10 characters)
    const keyStr = decodeForNumber.slice(0, 10);

    // Convert the key string back to a number
    const highestKey = parseInt(keyStr, 10);

    // Check if we have a valid secret key for the extracted highestKey
    if (!secretKeyObject[highestKey]) {
      throw new Error(
        i18n.t('auth:message.error.find_secret_key', {
          postProcess: 'capitalizeFirstChar',
        })
      );
    }

    const secretKeyEntry = secretKeyObject[highestKey];

    let nonceBase64, encryptedDataBase64;

    // Determine if typeNumber exists by checking if the next 3 characters after keyStr are digits
    const possibleTypeNumberStr = decodeForNumber.slice(10, 13);
    const hasTypeNumber = /^\d{3}$/.test(possibleTypeNumberStr); // Check if next 3 characters are digits

    if (secretKeyEntry.nonce) {
      // Old format: nonce is present in the secretKeyObject, so no type number exists
      nonceBase64 = secretKeyEntry.nonce;
      encryptedDataBase64 = decodeForNumber.slice(10); // The remaining part is the encrypted data
    } else {
      if (hasTypeNumber) {
        // const typeNumberStr = new TextDecoder().decode(typeNumberBytes);
        if (decodeForNumber.slice(10, 13) !== '001') {
          const decodedBinary = base64ToUint8Array(decodedData);
          const highestKeyBytes = decodedBinary.slice(0, 10); // if ASCII digits only
          const highestKeyStr = new TextDecoder().decode(highestKeyBytes);

          const nonce = decodedBinary.slice(13, 13 + 24);
          const encryptedData = decodedBinary.slice(13 + 24);
          const highestKey = parseInt(highestKeyStr, 10);

          const messageKey = base64ToUint8Array(
            secretKeyObject[+highestKey].messageKey
          );
          const decryptedBytes = nacl.secretbox.open(
            encryptedData,
            nonce,
            messageKey
          );

          // Check if decryption was successful
          if (!decryptedBytes) {
            throw new Error(
              i18n.t('question:message.error.decryption_failed', {
                postProcess: 'capitalizeFirstChar',
              })
            );
          }

          // Convert the decrypted Uint8Array back to a Base64 string
          return uint8ArrayToBase64(decryptedBytes);
        }
        // New format: Extract type number and nonce
        nonceBase64 = decodeForNumber.slice(13, 45); // Extract nonce (next 32 characters after type number)
        encryptedDataBase64 = decodeForNumber.slice(45); // The remaining part is the encrypted data
      } else {
        // Old format without type number (nonce is embedded in the message, first 32 characters after keyStr)
        nonceBase64 = decodeForNumber.slice(10, 42); // First 32 characters for the nonce
        encryptedDataBase64 = decodeForNumber.slice(42); // The remaining part is the encrypted data
      }
    }

    // Convert Base64 strings to Uint8Array
    const Uint8ArrayData = base64ToUint8Array(encryptedDataBase64);
    const nonce = base64ToUint8Array(nonceBase64);
    const messageKey = base64ToUint8Array(secretKeyEntry.messageKey);

    if (!(Uint8ArrayData instanceof Uint8Array)) {
      throw new Error(
        i18n.t('auth:message.error.invalid_uint8', {
          postProcess: 'capitalizeFirstChar',
        })
      );
    }

    // Decrypt the data using the nonce and messageKey
    const decryptedData = nacl.secretbox.open(
      Uint8ArrayData,
      nonce,
      messageKey
    );

    // Check if decryption was successful
    if (!decryptedData) {
      throw new Error(
        i18n.t('question:message.error.decryption_failed', {
          postProcess: 'capitalizeFirstChar',
        })
      );
    }

    // Convert the decrypted Uint8Array back to a Base64 string
    return uint8ArrayToBase64(decryptedData);
  }

  return;
};

/**
 * Reads data that names one key number for trying several key entries: each
 * entry is read exactly as `decryptSingle` reads `{ [keyNumber]: entry }`
 * with `skipDecodeBase64`, but the data is decoded once. Answers a function
 * that opens it with one entry (one secretbox open; null when that entry
 * doesn't open it), or null when the data isn't base64.
 */
const entryOpener = (
  data64: string
):
  | ((entry: { messageKey: string; nonce?: string }) => {
      opened: string | null;
      bytes: number;
    })
  | null => {
  let decoded: string;
  try {
    decoded = atob(data64);
  } catch {
    return null;
  }
  const decode = (base64: string): Uint8Array | null => {
    try {
      return base64ToUint8Array(base64);
    } catch {
      return null;
    }
  };
  // The nonce and box when the entry has no nonce of its own (the nonce is
  // in the data), and the box when it has one: each read once, when needed.
  let embedded: { nonce: Uint8Array | null; box: Uint8Array | null } | null =
    null;
  const embeddedBox = () => {
    if (embedded) return embedded;
    const typeNumber = decoded.slice(10, 13);
    if (/^\d{3}$/.test(typeNumber) && typeNumber !== '001') {
      const bytes = decode(data64);
      embedded = bytes
        ? { nonce: bytes.slice(13, 13 + 24), box: bytes.slice(13 + 24) }
        : { nonce: null, box: null };
    } else if (typeNumber === '001') {
      embedded = {
        nonce: decode(decoded.slice(13, 45)),
        box: decode(decoded.slice(45)),
      };
    } else {
      embedded = {
        nonce: decode(decoded.slice(10, 42)),
        box: decode(decoded.slice(42)),
      };
    }
    return embedded;
  };
  let entryNonceBox: Uint8Array | null | undefined;
  return (entry) => {
    try {
      const messageKey = base64ToUint8Array(entry.messageKey);
      let nonce: Uint8Array | null;
      let box: Uint8Array | null;
      if (entry.nonce) {
        // Old format: the entry's nonce, the data after the key number.
        nonce = decode(entry.nonce);
        if (entryNonceBox === undefined)
          entryNonceBox = decode(decoded.slice(10));
        box = entryNonceBox;
      } else {
        ({ nonce, box } = embeddedBox());
      }
      if (!nonce || !box) return { opened: null, bytes: 0 };
      const opened = nacl.secretbox.open(box, nonce, messageKey);
      return {
        opened: opened ? uint8ArrayToBase64(opened) : null,
        bytes: box.length,
      };
    } catch {
      // Not this entry (a key or nonce of the wrong size).
      return { opened: null, bytes: 0 };
    }
  };
};

/**
 * `decryptSingle` for data that names one key number, tried with several key
 * entries in turn (a Q-App's group data and the merged key list): the data is
 * decoded once, so each entry costs one secretbox open. Answers the opened
 * data (base64) of the first entry that opens it, or null when none does.
 */
export const decryptSingleWithEntries = ({
  data64,
  entries,
}: {
  data64: string;
  entries: { messageKey: string; nonce?: string }[];
}): string | null => {
  const open = entryOpener(data64);
  if (!open) return null;
  for (const entry of entries) {
    const { opened } = open(entry);
    if (opened) return opened;
  }
  return null;
};

/** Bytes of data opened between two pauses of `decryptSingleWithEntriesAsync`. */
export const ENTRY_TRIES_YIELD_BYTES = 4 * 1024 * 1024;

/**
 * `decryptSingleWithEntries` that gives the window time between tries: after
 * every few MB of data tried, it waits a turn, so many keys tried on large
 * data never freeze Hub.
 */
export const decryptSingleWithEntriesAsync = async ({
  data64,
  entries,
  yieldEveryBytes = ENTRY_TRIES_YIELD_BYTES,
  pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
}: {
  data64: string;
  entries: { messageKey: string; nonce?: string }[];
  yieldEveryBytes?: number;
  pause?: () => Promise<void>;
}): Promise<string | null> => {
  const open = entryOpener(data64);
  if (!open) return null;
  let sincePause = 0;
  for (const entry of entries) {
    if (sincePause >= yieldEveryBytes) {
      sincePause = 0;
      await pause();
    }
    const { opened, bytes } = open(entry);
    if (opened) return opened;
    // At least one byte per try, so many tiny tries pause too.
    sincePause += Math.max(1, bytes);
  }
  return null;
};

export const decryptGroupEncryptionWithSharingKey = async ({
  data64EncryptedData,
  key,
}: any) => {
  const allCombined = base64ToUint8Array(data64EncryptedData);
  const str = 'qortalGroupEncryptedData';
  const strEncoder = new TextEncoder();
  const strUint8Array = strEncoder.encode(str);
  // Extract the nonce
  const nonceStartPosition = strUint8Array.length;
  const nonceEndPosition = nonceStartPosition + 24; // Nonce is 24 bytes
  const nonce = allCombined.slice(nonceStartPosition, nonceEndPosition);
  // Extract the shared keyNonce
  const keyNonceStartPosition = nonceEndPosition;
  const keyNonceEndPosition = keyNonceStartPosition + 24; // Nonce is 24 bytes
  // Extract the sender's public key
  const senderPublicKeyStartPosition = keyNonceEndPosition;
  const senderPublicKeyEndPosition = senderPublicKeyStartPosition + 32; // Public keys are 32 bytes
  // Calculate count first
  const countStartPosition = allCombined.length - 4; // 4 bytes before the end, since count is stored in Uint32 (4 bytes)
  const countArray = allCombined.slice(
    countStartPosition,
    countStartPosition + 4
  );
  const count = new Uint32Array(countArray.buffer)[0];
  // Then use count to calculate encryptedData
  const encryptedDataStartPosition = senderPublicKeyEndPosition; // start position of encryptedData
  const encryptedDataEndPosition = allCombined.length - (count * (32 + 16) + 4);
  const encryptedData = allCombined.slice(
    encryptedDataStartPosition,
    encryptedDataEndPosition
  );
  const symmetricKey = base64ToUint8Array(key);

  // Decrypt the data using the nonce and messageKey
  const decryptedData = nacl.secretbox.open(encryptedData, nonce, symmetricKey);

  // Check if decryption was successful
  if (!decryptedData) {
    throw new Error(
      i18n.t('question:message.error.decryption_failed', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  }
  // Convert the decrypted Uint8Array back to a Base64 string
  return uint8ArrayToBase64(decryptedData);
};

export function decryptGroupDataQortalRequest(data64EncryptedData, privateKey) {
  const allCombined = base64ToUint8Array(data64EncryptedData);
  const str = 'qortalGroupEncryptedData';
  const strEncoder = new TextEncoder();
  const strUint8Array = strEncoder.encode(str);
  // Extract the nonce
  const nonceStartPosition = strUint8Array.length;
  const nonceEndPosition = nonceStartPosition + 24; // Nonce is 24 bytes
  const nonce = allCombined.slice(nonceStartPosition, nonceEndPosition);
  // Extract the shared keyNonce
  const keyNonceStartPosition = nonceEndPosition;
  const keyNonceEndPosition = keyNonceStartPosition + 24; // Nonce is 24 bytes
  const keyNonce = allCombined.slice(
    keyNonceStartPosition,
    keyNonceEndPosition
  );
  // Extract the sender's public key
  const senderPublicKeyStartPosition = keyNonceEndPosition;
  const senderPublicKeyEndPosition = senderPublicKeyStartPosition + 32; // Public keys are 32 bytes
  const senderPublicKey = allCombined.slice(
    senderPublicKeyStartPosition,
    senderPublicKeyEndPosition
  );
  // Calculate count first
  const countStartPosition = allCombined.length - 4; // 4 bytes before the end, since count is stored in Uint32 (4 bytes)
  const countArray = allCombined.slice(
    countStartPosition,
    countStartPosition + 4
  );
  const count = new Uint32Array(countArray.buffer)[0];
  // A count the data can't hold (a damaged file, or another format) is
  // refused before the loop, which would otherwise run up to 2^32 times.
  const fixedBytes = strUint8Array.length + 24 + 24 + 32 + 16 + 4;
  if (
    allCombined.length < fixedBytes ||
    count > Math.floor((allCombined.length - fixedBytes) / 48)
  ) {
    throw new Error(
      i18n.t('question:message.error.decrypt', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  }
  // Then use count to calculate encryptedData
  const encryptedDataStartPosition = senderPublicKeyEndPosition; // start position of encryptedData
  const encryptedDataEndPosition = allCombined.length - (count * (32 + 16) + 4);
  const encryptedData = allCombined.slice(
    encryptedDataStartPosition,
    encryptedDataEndPosition
  );
  // Extract the encrypted keys
  // 32+16 = 48
  const combinedKeys = allCombined.slice(
    encryptedDataEndPosition,
    encryptedDataEndPosition + count * 48
  );
  if (!privateKey) {
    throw new Error(
      i18n.t('question:message.error.retrieve_keys', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  }
  const decodedPrivateKey = Base58.decode(privateKey);
  const convertedPrivateKey = ed2curve.convertSecretKey(decodedPrivateKey);
  const convertedSenderPublicKey = ed2curve.convertPublicKey(senderPublicKey);
  const sharedSecret = new Uint8Array(32);
  nacl.lowlevel.crypto_scalarmult(
    sharedSecret,
    convertedPrivateKey,
    convertedSenderPublicKey
  );
  for (let i = 0; i < count; i++) {
    const encryptedKey = combinedKeys.slice(i * 48, (i + 1) * 48);
    // Decrypt the symmetric key.
    const decryptedKey = nacl.secretbox.open(
      encryptedKey,
      keyNonce,
      sharedSecret
    );
    // If decryption was successful, decryptedKey will not be null.
    if (decryptedKey) {
      // Decrypt the data using the symmetric key.
      const decryptedData = nacl.secretbox.open(
        encryptedData,
        nonce,
        decryptedKey
      );
      // If decryption was successful, decryptedData will not be null.
      if (decryptedData) {
        return decryptedData;
      }
    }
  }
  throw new Error(
    i18n.t('question:message.error.decrypt', {
      postProcess: 'capitalizeFirstChar',
    })
  );
}

export function hasPrivateString(base64: string) {
  try {
    const allCombined = base64ToUint8Array(base64);
    const strEncoder = new TextEncoder();

    // Check for both possible markers
    const markers = ['qortalGroupEncryptedData', 'qortalEncryptedData'];

    for (const marker of markers) {
      const markerUint8Array = strEncoder.encode(marker);

      // Check if the data is long enough to contain the marker
      if (allCombined.length >= markerUint8Array.length) {
        // Check if the beginning matches the marker string
        let matches = true;
        for (let i = 0; i < markerUint8Array.length; i++) {
          if (allCombined[i] !== markerUint8Array[i]) {
            matches = false;
            break;
          }
        }

        if (matches) {
          return true;
        }
      }
    }

    return false;
  } catch (error) {
    return false;
  }
}

export function decryptGroupData(
  data64EncryptedData: string,
  privateKey: string
) {
  const allCombined = base64ToUint8Array(data64EncryptedData);
  const str = 'qortalGroupEncryptedData';
  const strEncoder = new TextEncoder();
  const strUint8Array = strEncoder.encode(str);
  // Extract the nonce
  const nonceStartPosition = strUint8Array.length;
  const nonceEndPosition = nonceStartPosition + 24; // Nonce is 24 bytes
  const nonce = allCombined.slice(nonceStartPosition, nonceEndPosition);
  // Extract the shared keyNonce
  const keyNonceStartPosition = nonceEndPosition;
  const keyNonceEndPosition = keyNonceStartPosition + 24; // Nonce is 24 bytes
  const keyNonce = allCombined.slice(
    keyNonceStartPosition,
    keyNonceEndPosition
  );
  // Extract the sender's public key
  const senderPublicKeyStartPosition = keyNonceEndPosition;
  const senderPublicKeyEndPosition = senderPublicKeyStartPosition + 32; // Public keys are 32 bytes
  const senderPublicKey = allCombined.slice(
    senderPublicKeyStartPosition,
    senderPublicKeyEndPosition
  );
  // Calculate count first
  const countStartPosition = allCombined.length - 4; // 4 bytes before the end, since count is stored in Uint32 (4 bytes)
  const countArray = allCombined.slice(
    countStartPosition,
    countStartPosition + 4
  );
  const count = new Uint32Array(countArray.buffer)[0];
  // A count the data can't hold (a damaged file, or another format) is
  // refused before the loop, which would otherwise run up to 2^32 times.
  const fixedBytes = strUint8Array.length + 24 + 24 + 32 + 16 + 4;
  if (
    allCombined.length < fixedBytes ||
    count > Math.floor((allCombined.length - fixedBytes) / 48)
  ) {
    throw new Error(
      i18n.t('question:message.error.decrypt', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  }
  // Then use count to calculate encryptedData
  const encryptedDataStartPosition = senderPublicKeyEndPosition; // start position of encryptedData
  const encryptedDataEndPosition = allCombined.length - (count * (32 + 16) + 4);
  const encryptedData = allCombined.slice(
    encryptedDataStartPosition,
    encryptedDataEndPosition
  );
  // Extract the encrypted keys
  // 32+16 = 48
  const combinedKeys = allCombined.slice(
    encryptedDataEndPosition,
    encryptedDataEndPosition + count * 48
  );
  if (!privateKey) {
    throw new Error(
      i18n.t('question:message.error.retrieve_keys', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  }
  const decodedPrivateKey = Base58.decode(privateKey);
  const convertedPrivateKey = ed2curve.convertSecretKey(decodedPrivateKey);
  const convertedSenderPublicKey = ed2curve.convertPublicKey(senderPublicKey);
  const sharedSecret = new Uint8Array(32);
  nacl.lowlevel.crypto_scalarmult(
    sharedSecret,
    convertedPrivateKey,
    convertedSenderPublicKey
  );
  for (let i = 0; i < count; i++) {
    const encryptedKey = combinedKeys.slice(i * 48, (i + 1) * 48);
    // Decrypt the symmetric key.
    const decryptedKey = nacl.secretbox.open(
      encryptedKey,
      keyNonce,
      sharedSecret
    );

    // If decryption was successful, decryptedKey will not be null.
    if (decryptedKey) {
      // Decrypt the data using the symmetric key.
      const decryptedData = nacl.secretbox.open(
        encryptedData,
        nonce,
        decryptedKey
      );
      // If decryption was successful, decryptedData will not be null.
      if (decryptedData) {
        return { decryptedData, count };
      }
    }
  }
  // No copy of the key opened: the account isn't in this key file. Callers
  // tell it by the error's code, not by its text.
  throw notInKeyFileError(
    i18n.t('question:message.error.decrypt', {
      postProcess: 'capitalizeFirstChar',
    })
  );
}

export function uint8ArrayStartsWith(uint8Array, string) {
  const stringEncoder = new TextEncoder();
  const stringUint8Array = stringEncoder.encode(string);
  if (uint8Array.length < stringUint8Array.length) {
    return false;
  }
  for (let i = 0; i < stringUint8Array.length; i++) {
    if (uint8Array[i] !== stringUint8Array[i]) {
      return false;
    }
  }
  return true;
}

export function decryptDeprecatedSingle(uint8Array, publicKey, privateKey) {
  const combinedData = uint8Array;
  const str = 'qortalEncryptedData';
  const strEncoder = new TextEncoder();
  const strUint8Array = strEncoder.encode(str);
  const nonce = combinedData.slice(
    strUint8Array.length,
    strUint8Array.length + 24
  );
  const _encryptedData = combinedData.slice(strUint8Array.length + 24);

  const _publicKey = window.parent.Base58.decode(publicKey);
  if (!privateKey || !_publicKey) {
    throw new Error(
      i18n.t('question:message.error.retrieve_keys', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  }
  const convertedPrivateKey = ed2curve.convertSecretKey(privateKey);
  const convertedPublicKey = ed2curve.convertPublicKey(_publicKey);
  const sharedSecret = new Uint8Array(32);
  nacl.lowlevel.crypto_scalarmult(
    sharedSecret,
    convertedPrivateKey,
    convertedPublicKey
  );
  const _chatEncryptionSeed = new window.parent.Sha256()
    .process(sharedSecret)
    .finish().result;
  const _decryptedData = nacl.secretbox.open(
    _encryptedData,
    nonce,
    _chatEncryptionSeed
  );
  if (!_decryptedData) {
    throw new Error(
      i18n.t('question:message.error.decrypt', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  }
  return uint8ArrayToBase64(_decryptedData);
}
