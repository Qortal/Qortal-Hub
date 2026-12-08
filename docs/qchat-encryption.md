# Q-Chat end-to-end encryption: formats

This page describes how Reticulum Q-Chat payloads in private groups and direct
messages (DMs) are encrypted: the key derivations, the payload envelope, the
key list entries and the file chunk format.

`electron/src/reticulum-e2e.ts` implements all of it. The Electron main process
and the renderer both import that one module (the renderer imports it from
`electron/src`, as it does other shared modules). It uses only tweetnacl, which
both sides have, so HMAC and HKDF are built on tweetnacl's SHA-512
(`nacl.hash`). Tests check them against Node's own `createHmac` and
`hkdfSync('sha512', …)`.

`electron/src/reticulum-e2e.vectors.json` holds fixed test vectors, so other
clients can check their code against Hub's. They were made with an independent
implementation (Node's crypto for HMAC, HKDF and SHA-512, tweetnacl for
`secretbox`), and two tests run them: one in the main process, one in the
renderer.

This module only provides the formats. Sending and opening encrypted chat
messages are separate changes.

## Building blocks

```text
HMAC         HMAC-SHA-512 (RFC 2104)
HKDF         HKDF with HMAC-SHA-512 (RFC 5869), 32-byte output
salt         UTF-8 "qortal-rchat-e2e-v1"
info(list)   UTF-8 of JSON.stringify(list); every element a string,
             numbers written in decimal
secretbox    XSalsa20-Poly1305 (tweetnacl), random 24-byte nonce
```

The `info` list is JSON, so no field can run into the next one: `["ab","c"]`
and `["a","bc"]` give different keys. It is exactly what ECMAScript's
`JSON.stringify` writes: no whitespace; `"` and `\` escaped with a backslash;
control characters below U+0020 as `\b`, `\t`, `\n`, `\f`, `\r` or `\u00XX`
(lower-case hex), and lone surrogates as `\uXXXX` (lower-case hex); every
other character, non-ASCII included, written as itself. The text is then
encoded as UTF-8. So `["a","é\"\\"]` is the info for the list `a`, `é"\`.

## Keys

### DMs

```text
shared  = X25519(ed2curve(my private key), ed2curve(peer public key))
K_conv  = HKDF(ikm = shared, salt, info(["rchat-dm-conv-v1", conversationId]))
K_event = HKDF(ikm = K_conv, salt,
               info(["rchat-dm-event-v1", conversationId, eventId,
                     senderAddress, eventType]))
```

The X25519 step happens where the account's private key is, in the renderer's
background code. `conversationKey(shared, conversationId)` and
`dmEventKey(K_conv, info)` do the rest. An all-zero shared secret is refused.

### Private groups

Each private group has two key lists, published as key files: the group key
list, which every member can open, and the admin key list, which only admins
can open. `K_n` is the 32 bytes of the base64 `messageKey` of entry number `n`
in one of them.

```text
K_event   = HKDF(ikm = K_n, salt,
                 info(["rchat-group-event-v1", groupId, channelId, eventId,
                       authorAddress, eventType, scope]))
K_mention = HKDF(ikm = K_n, salt, info(["rchat-mention-v1", groupId, eventId]))
mention   = first 32 bytes of HMAC-SHA-512(K_mention, UTF-8 address),
            64 lowercase hex
key id    = first 8 bytes of SHA-512(UTF-8 "qortal-rchat-key-fp-v1" ‖ K_n),
            16 lowercase hex (the key fingerprint)
```

- `groupId` is written in decimal, with no leading zeros.
- `channelId` is the event's signed channel ID, normalised the way Hub signs
  it: trimmed, lower case, 2 to 40 characters of `a-z`, `0-9` and `-` that
  neither start nor end with `-`, and `general` for anything else or when none
  is given. `groupEventKey` normalises it itself, with the same rule as main's
  `normalizeReticulumChatChannelId`; a test keeps the two equal.
- `scope` is the envelope's `s` (`g` or `a`), so a ciphertext can't be moved
  between the group key and the admin key.
- `K_n` is the key the event's envelope names: entry `kn` of the group key list
  for `g`, of the admin key list for `a`. The mention key comes from that same
  key, so the mentions in an admins-only message are keyed with the admin key.
- Mention hashes are keyed per message: without the group key nobody can tell
  who was mentioned, or that two messages mention the same person. The
  address is used exactly as given.

Every event has its own key, bound to its ID, author, type and place. A member
can't re-sign someone else's ciphertext as their own event, or move it to
another channel, group or scope: it won't open there.

Derived keys stay in memory and are never published.

## The envelope

The payload string (`encryptedPayload` for groups, `payload` for DMs) becomes
a JSON object:

```text
{"e2e":1,"s":"g","kn":3,"kf":"9f2c4e1ab07d3355","n":"<base64, 24 bytes>","c":"<base64>","expiresInMs":2592000000}
```

| Field              | Meaning                                                                  |
| ------------------ | ------------------------------------------------------------------------ |
| `e2e`              | format version, 1                                                        |
| `s`                | scope: `d` DM, `g` the group key list, `a` the admin key list            |
| `kn`               | key number in that list (groups only)                                    |
| `kf`               | key fingerprint, 16 lowercase hex characters (groups only)               |
| `n`                | the nonce, 24 bytes                                                      |
| `c`                | `secretbox` of the UTF-8 payload string, unchanged, under `K_event`      |
| `expiryDurationMs` | as today; group messages carry it only when their sender chose an expiry |
| `expiresInMs`      | group messages without their own expiry: the channel's expiry when sent  |

`expiryDurationMs` and `expiresInMs` stay readable so expiry works on Hubs
without the key, and on 3.0.x Hubs, which read `expiresInMs` when
`expiryDurationMs` is absent.

### One canonical form

An envelope is written in exactly one form, and Hubs accept only that form, so
every Hub recognises the same strings as envelopes:

- the keys in the order `e2e, s, kn, kf, n, c, expiryDurationMs, expiresInMs`,
  optional keys left out, no spaces, no escapes, no other keys;
- `n` and `c` in standard base64 with padding, and the unused bits of the
  last character zero;
- `n` exactly 24 bytes, `c` at least 16 (the authenticator);
- `kn` a safe integer and `kf` 16 lowercase hex characters for `g` and `a`,
  neither for `d`;
- the expiry fields numbers when present.

Hub itself writes the expiry fields only as whole, non-negative numbers of
milliseconds (0 for none).

`isE2eEnvelope(text)` is true only when the text starts with `{"e2e":1,`,
parses, has valid fields and equals its canonical re-serialisation. It is never
true for plain payloads, the delete marker (`{"deleted":true,"eventId":…}`) or
near-misses. `parseE2eEnvelope(text)` returns the fields, or null.

### Sealing and opening

- `sealPayload(options)` takes `plaintext`, `scope`, `key` (the conversation
  key for `d`, key `keyNumber` of the list for `g` and `a`), `keyNumber`,
  `info` (the event's fields) and the expiry fields. It derives `K_event`, and
  returns the canonical envelope with a new random nonce. The scope in the
  derivation is always the envelope's own. It refuses text with a lone
  surrogate, which UTF-8 can't carry unchanged.
- `openPayload(text, key, info)` returns `{ ok: true, plaintext }` or
  `{ ok: false, reason }`, and never throws. The reasons are `not_envelope`,
  `wrong_kind` (DM fields for a group envelope, or the other way round),
  `bad_key`, `bad_info`, `key_mismatch` (the key's fingerprint isn't `kf`),
  `failed` (the authenticator didn't match) and `bad_plaintext` (not UTF-8).
  `plaintext` is exactly the text that was sealed, a leading U+FEFF included
  (`TextDecoder` drops it unless `ignoreBOM` is set).
- `envelopeBytes(plaintextBytes, fields)` gives the envelope's exact size for
  a payload of that many UTF-8 bytes, for the composers' size meters.

Sizes: for a payload of `p` bytes, `c` is 4 × ⌈(p + 16) / 3⌉ characters. The
other fields add 94 bytes to a group envelope with a one-digit key number and
63 to a DM, plus the expiry fields when present (`,"expiresInMs":2592000000`
is 25 bytes). So a 244-byte group payload with a 30-day `expiresInMs` becomes
467 bytes, and an 80-byte DM payload with a one-day `expiryDurationMs` 219.

### Signatures and payload hashes

The signed field sets don't change. `payloadHash` stays SHA-256 of the payload
string, which is now the envelope, and the signature covers it, so any Hub,
server or relay can check who wrote an event without the key, and a changed
ciphertext breaks the signature. No hash or signature of the plaintext is
published.

## What stays readable

| Field                                              | Why                                                    |
| -------------------------------------------------- | ------------------------------------------------------ |
| `eventType`                                        | sync, edits, deletes, telling settings from messages   |
| `groupId`, `channelId`                             | routing, serving checks, cursors                       |
| author address, public key, stream ID and sequence | signature checks and gap repair                        |
| `timestamp`                                        | order, cursors, expiry                                 |
| `targetEventId`                                    | edits, reactions and deletes, also on Hubs without key |
| `replyToEventId`                                   | fetching missing parent messages                       |
| `mentionTargets`                                   | the @here / @everyone check                            |
| `mentionAddressHashes`                             | kept, but keyed per message                            |
| `payloadHash`, `signature`                         | over the envelope                                      |
| the envelope's `s`, `kn`, `kf` and expiry fields   | which key to use, admins-only serving, expiry          |

Encrypted: message text, edits, reaction emoji, file names, types and sizes,
image dimensions, mentioned addresses, and channel and category names and
settings.

## Key list entries

A key list maps key numbers to entries. `validGroupKeyEntry(number, entry)`
accepts:

- a key number matching `^[1-9][0-9]{0,8}$` (1 to 999999999, no leading
  zeros);
- an entry whose `messageKey` decodes to exactly 32 bytes, not all zero.
  It is decoded as Hub's key file readers decode it, with `atob` (forgiving
  base64: standard alphabet, padding optional, ASCII whitespace skipped), so an
  entry gives the same key bytes as it does today.

The entry object is kept whole: an entry from 2024 keeps its `nonce` (the
older key file format needs it), and a newer entry keeps its `recipients`.
`validGroupKeyEntries(list)` returns the valid entries and reports every other
one (logged by default, with its number only, never its key).
`groupKeyFromEntry(entry)` gives an entry's 32 key bytes.

## Files

Each file gets a random 32-byte key and a random 16-byte nonce prefix, and is
encrypted in chunks:

```text
FILE_PLAIN_CHUNK  = 65520 bytes of plaintext in every chunk but the last
FILE_CIPHER_CHUNK = 65536 bytes (16 of them fill one 1 MiB transfer range)
chunk nonce       = prefix (16 bytes) ‖ chunk index (8 bytes, big-endian),
                    top bit set on the last chunk
chunk             = secretbox(plaintext chunk, chunk nonce, file key)
```

- A file has `max(1, ceil(size / 65520))` chunks: every chunk but the last is
  full, and an empty file is one empty last chunk. `fileChunkCount(size)` and
  `encryptedFileSize(size)` give the count and the encrypted size.
- Because the last chunk carries its own flag and every chunk its index, a file
  cut short at a chunk boundary, or with chunks in the wrong order, fails to
  open.
- `sealFileChunk(...)` and `openFileChunk(...)` work on one chunk, so a partial
  download opens chunk by chunk. `openFileChunk` returns null, and never
  throws, when a chunk doesn't open at the place given.
