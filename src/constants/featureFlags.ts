export const isDisabledLegacy = true;

/**
 * When Hub starts sending a DM conversation encrypted
 * (docs/qchat-encryption.md, "Encrypted DMs"):
 * - `'off'`: never starts one;
 * - `'when_ready'`: once every author stream the peer used in it in the last
 *   30 days can read encrypted DMs (at least one);
 * - `'always'`: at once, even before the peer's public key is known (a
 *   message then waits until it is found, and is never sent plain).
 * A conversation that already holds an encrypted message keeps encrypting
 * whatever this says, and reading is never switched off.
 */
export type QchatE2eDmSendMode = 'off' | 'when_ready' | 'always';

export const qchatE2eDmSend: QchatE2eDmSendMode = 'off';
