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

## How a Hub opens envelopes

The main process opens envelopes; the renderer seals them (it holds the
account's keys) and hands main copies of the keys it needs.

- **Keys** (`electron/src/reticulum-chat-e2e-keys.ts`): DM conversation keys
  and each group's key list and admin key list, for the signed-in account
  only, in memory only. They are zeroed when Hub locks, the account signs out
  or another account signs in, and none are taken while Hub is locked
  (`reticulumChat:setLocked`). An envelope is looked up only in the list its
  scope names, by fingerprint first and key number second.
- **Opened text** is kept in a bounded cache, never on a stored event:
  stored events are served and sent whole. An entry is found by the event's
  kind and every signed field the key derivation reads, and is returned only
  for the exact payload it was opened from. Events from other Hubs and from
  the renderer are cut to their signed fields before they are stored or
  shown. Keys handed in as base64 are copied out of Node's buffer pool and
  the pooled bytes zeroed (best effort: strings can't be zeroed).
- **What the renderer gets**: every copy of an event main hands the renderer
  carries two local fields, `payloadState` (`plain`, `opened`, `waiting_key`
  or `unreadable`) and, when opened, `openedPayload` (the payload string as it
  was before sealing).
- **Waiting for a key**: an envelope that doesn't open is stored as it is and
  listed in `rchat_e2e_pending`. Nothing is worked out from it meanwhile (no
  search text, mentions, file references or "has files"; channel settings are
  parked). When its key comes, it is processed again.
- **Shared database**: every Hub instance on a PC shares the chat database,
  older versions included. An updated Hub marks the rows it looks at
  (`e2e_scope`: the envelope's scope, or `-`), so the pass after another
  instance's notification sees only rows written since. It keeps what it
  worked out from opened text in `rchat_e2e_derived`, and puts it back at
  start and after another instance's notification, since older versions
  reset it from the raw envelope (after a notification, only where one query
  finds such a reset: "has files" not as worked out, or a missing search or
  mention row). Those rows go with their message (expiry, delete, pruning),
  and rows whose message an older version removed are dropped at the next
  pass. The database holds opened text for the accounts on that PC (search
  index, `rchat_e2e_derived`): an updated Hub shows a snippet only to an
  account that opens the event, but a 3.0.x Hub on the same PC searches
  without that check.
- **Admins only**: scope `a` is the readable signal. Such events are served,
  imported and put in digests only for admins, and an account that isn't an
  admin never sees one in its history, counts or summaries, even when another
  account on the PC stored it. An edit, reaction, delete or reply whose target
  is held as scope `a` is served only to admins too. An edit, reaction or
  reply of one must have scope `a` itself: a plain one that comes after its
  target is refused, and one taken before its target came is refused the
  same way once the target is stored (marker, and out of the cache as an
  evicted event; one this Hub published itself stays). A plain delete is
  taken, whether it comes before or after its target (it has nothing to
  read, and GO and older Hubs send only plain deletes). A channel whose
  newest admin settings envelope has scope `a` is admins-only, even for a
  member without the admin key (`rchat_e2e_channel_flags`). Later plain
  settings keep it so (an admin whose Hub can't open the `a` settings, GO or
  3.0.x, sends its stale read mode with any change), also once the `a`
  settings have left the cache: the flag row names them, and while their
  author is still an admin, their header (kept on eviction) places them
  among the settings events still held. Settings sealed with the group key
  (`g`) open it again. Refusals caused only by this are quiet (older Hubs
  can't see the scope and serve these events to anyone): no violation, and
  a window that can't be verified because of one is none either. A refusal
  because of the author (scope `a` from a non-admin, a plain edit, reaction
  or reply of an admins-only event) gets the rejected-event marker; one
  because this account isn't an admin only takes the event out of the gap
  list, so it comes once the account is one. When an admin check can't be
  made, the event is tried again later.
- **Mentions**: an encrypted message's mentioned addresses are checked against
  the keyed hashes when it opens, and recorded as mentions then.
- **Expiry**: a message's own expiry is the envelope's `expiryDurationMs`;
  `expiresInMs` stands in for the channel's expiry only while this Hub doesn't
  know the channel's settings, and channel expiry changes reach envelopes as
  they reach plain messages. When a known channel's newest settings wait for
  their key, their clear `expiryDurationMs` (0 = none) is the channel's
  expiry meanwhile.
- **Snapshots**: v3 snapshots carry settings, and a hash of them, in the
  clear. A Hub records every channel and category whose projected settings
  took anything from an opened envelope (`rchat_e2e_sealed_metadata`, never
  removed, so the record outlives the event, which the cache may evict), and
  leaves those out of the v3 snapshots it builds, with their revisions, as
  well as any whose newest settings event it holds as an envelope. A plain
  later event (an older admin's Hub can't seal, for instance a reorder) doesn't
  bring a channel back. Channels filed under a category left out are left
  out too (a snapshot naming a category it doesn't hold isn't valid). A
  sealed built-in channel goes in as its default row, without a revision:
  Hubs apply only rows with a revision, so nothing changes where it arrives,
  and members keep listing it. A v3 snapshot never replaces a channel or
  category this Hub records as sealed, or a channel whose admins-only flag
  an envelope decides (`rchat_e2e_channel_flags`), whatever head it names,
  and a rebuild gives such a channel back to its events. A settings envelope
  still waiting for its key counts as sealed too: the channel is left out of
  the snapshot, and the snapshot is still built. A snapshot leaving such a
  channel out, or one filed under such a category, therefore says nothing
  about who reads it: for an account that isn't an admin, main lists it by
  its row and its admins-only flag, where a plain channel an older snapshot
  carried and a newer one leaves out is no longer listed. The shared
  database keeps a sealed entity's opened settings, but its stored revision
  carries a hash of the sealed head (`sealedMetadataEntityStateHash`), never
  of the opened settings: an older Hub sharing the database checks each row
  against its revision before it signs a snapshot, so it signs none for that
  group and keeps serving its older one.
- **Hello**: Hubs that open envelopes advertise the optional feature `e2`.

In the renderer, every reader of a payload (the group and DM chat, reactions,
notifications, the DM OS notification, search results, Q-Land chat) reads it
through `src/utils/reticulumOpenedPayload.ts`:

- A payload that isn't an envelope is read as it is, whatever the copy says;
  an envelope is read only from `openedPayload`, and never shown as text when
  it isn't open.
- A message waiting for its key shows "Waiting for the key to show this
  message", or "This message can't be opened", and can't be edited. Edits and
  reactions wait until they open; deletes need only their signed target.
- A copy with a new `payloadState` or `openedPayload` replaces the one the
  chat holds, and the message is shown again in its place.
- Channel and category settings are applied by main from its own stored copy
  (`applyChannelMetadata` takes only the event ID). Search text and mentions
  of envelopes are worked out by main when they open; it refuses the
  renderer's for them.
- A DM notification for a DM main hasn't opened says "New encrypted message".
- An opened payload can't set the envelope's fields, the payload state or the
  chat item's own marks (`reticulumEventEnvelope.ts`).

## How a Hub gets its keys

Keys reach main only from Hub's own window, through four IPC calls
(`electron/src/reticulum-chat-e2e-ipc.ts`; renderer side
`src/lib/reticulum/e2eKeysBridge.ts`), each refused for any other window or
frame:

- `setE2eKeys({ account, dm, group })` hands main DM conversation keys and
  group or admin key list entries. Every entry is checked and copied field
  by field (a key is the canonical base64 of 32 bytes; a conversation ID is
  64 hex characters); one with a wrong shape is left out and counted as
  rejected. Keys are taken only for the account registered with
  `setLocalDmAddresses` since the last sign-out, and never while Hub is
  locked: the renderer sends none then, and main refuses them.
- `onKeysNeeded` tells Hub's window that main stored an envelope naming a key
  number above the highest it holds for that list. Main asks at most once
  per list every 3 minutes, never while locked, and never for the admin key
  list of a group the account doesn't admin.
- `getE2eGroups()` and `markE2eGroup(groupId, reason)` read and set the
  record that a group encrypts (`rchat_e2e_groups`, shared by every account
  and Hub on the PC, never removed). Hub sets it when a group's merged key
  list has an entry with `recipients`, or a validated key notice came, and
  main sets it when it stores a group envelope. A failed read is kept apart
  from "not marked" (`getE2eMarkedGroupsResult`).

Main drops every key on lock, sign-out and account switch, also when the
signed-in account is removed without a sign-out. A main process that starts
again holds none: Hub's window hands them over again when Reticulum chat
becomes ready.

### DM keys

- `deriveReticulumDmKey({ peerAddress, peerPublicKey })` runs in the
  background code, where the account's private key is, for Hub's own window
  only. The peer's public key must derive the peer's address; X25519 of the
  two converted keys must not be all zero. The private key, the shared
  secret and the key it made are zeroed once the answer is sent. A self-DM
  uses the account's own public key as the peer's.
- `getReticulumDmKey(...)` (`src/lib/reticulum/e2eDmKeys.ts`) caches each key
  per account and conversation, hands it to main and answers only once main
  holds it, so main can open the sent copy and the replies. A key main
  refused stays cached and is handed over again. A key derived for another
  account than the caller named, or finished after the keys were dropped, is
  thrown away.
- `useReticulumDmKeys` (mounted in `App.tsx`, main window only) derives the
  keys of the conversations in the DM list when it loads, newest first. The
  peer's key comes only from this PC, from the peer's own signed DMs: nothing
  is asked of the node, so the DM list isn't revealed to it. A conversation
  it doesn't reach (beyond the 200 newest, or with no signed DM from the peer
  among its 50 newest events) gets no key from it. Sealing a DM there derives
  one, and so does opening the conversation once it encrypts; a DM that waits
  for a key says so (see "Encrypted DMs").
- The renderer's keys are dropped and zeroed on lock, sign-out and account
  switch, and derived again after unlock.

### Group keys

- `loadGroupKeyUnion(groupId, scope)` (`src/components/Group/groupKeyUnionLoader.ts`)
  reads one key list: the group key (`g`, `symmetric-qchat-group-<id>`) or
  the admin key (`a`, `admins-symmetric-qchat-group-<id>`). It opens every
  current admin's key file, found by the admins' registered names (no search
  without one: `no_admin_names`; a file under any other name is left out), and
  the key files this account opened before, which Hub keeps sealed, as
  downloaded, per account (`groupKeyFileStore.ts`: only the files that hold a
  key no newer kept file holds, at most 8 per list). So a key whose only publisher
  stopped being an admin, or that a file published from an older copy lacks,
  isn't lost.
- Every entry is checked (`validGroupKeyEntries`) and kept whole. Entries are
  told apart by number and fingerprint (`groupKeyUnion.ts`): two keys published
  under one number are both kept and reported as a collision, and a key found
  in several files keeps the newest file's entry, with any field it lacks
  (a 2024 `nonce`) filled in from an older copy.
- The answer is `ok` (the newest current file opened, or there is none and a
  kept file did), `not_in_file` (the newest file holds no copy for this
  account), `no_file` (every search succeeded and found nothing),
  `no_admin_names` or `network` (couldn't check). Every answer carries the
  keys this account can open, so a member left out of the newest file still
  reads older messages. A file that doesn't open for this account is told
  apart by a code (`not_in_key_file`, `groupKeyFileErrors.ts`), never by the
  error's text.
- The loader (`groupE2eKeyLoader.ts`, run by `useGroupE2eKeyLoader` in
  `Group.tsx` while Reticulum chat is on) keeps the lists of every private
  group the account is in, and the admin key where it is an admin, and hands
  them to main. It loads a list again every 10 to 15 minutes; every 2
  minutes while, in a group that encrypts (or whose record couldn't be read),
  the list doesn't cover this account, couldn't be checked or has no file; on
  a validated key notice (the `qchatGroupKeyNotice` event); and when main
  names a key number above the highest it holds (at most once per group every
  3 minutes, a request inside that window waiting for its end, then every 2
  minutes for up to 30 minutes until the key is held). At most 3 loads run at
  a time. While Hub is locked it loads nothing and holds no opened key, and
  every list is `loading` until it is loaded again; a sign-out or another
  account drops everything.
- Each list is handed to main in its own call, at most its 1,024 highest keys
  (all main keeps). A hand-over main refuses (Reticulum chat starting, the
  account not registered there yet) is tried again every 15 seconds, 8 times,
  and again when main says it is ready.
- Key states per list: `loading`, `covered`, `not_covered`, `no_key` (no file,
  and the group is known not to encrypt; for both lists) and `error` (Core or
  QDN didn't answer, no admin has a name, a newer key file than the one last
  read couldn't be read, or no file was found for a group that encrypts or
  whose record couldn't be read). An error is never taken for "no key". A
  group key entry with `recipients` records the group as encrypting.
- Requests have time limits (20 s for the admin list and the search, 60 s for
  a download, body included), and a file larger than 16 MiB of base64 isn't
  read. A file whose recipient count doesn't fit its size is refused before
  any decryption is tried. Kept files: at most 256 KiB each and 1 MiB per
  account.
- The chat gets the selected private group's states (`groupKeyState`). For a
  group that encrypts, a failed check says "Couldn't check the group key"
  above the chat, with Retry. The old key panel (`groupSectionUsesSecretKey`)
  still never covers Reticulum chat.

## Encrypted DMs

How a Hub decides whether a Reticulum DM is sent sealed
(`useReticulumDirectChat.publish`, `src/lib/reticulum/dmE2eSend.ts`, main's
`getDirectE2eState`).

- **Plain DMs say the sender can read sealed ones.** Every plain DM payload is
  JSON with `"e2eReady": 1` at the top level (signed with the rest; older Hubs
  ignore it). A sealed payload is today's payload string, unchanged.
- **Readiness is per author stream** (`senderStreamId`, one per Hub
  installation). A stream is ready when its newest plain DM in the
  conversation carries `e2eReady`, or when it has sent a DM envelope. Main
  reads the peer's streams of the last 30 days (`isDirectE2eStreamReady`, 20
  newest events each); a stream without an ID (older Hubs) can't be ready,
  and with more than 32 streams one more is answered as not ready.
- **Once encrypted, always encrypted.** A DM envelope marks its conversation
  in `rchat_e2e_dm_conversations`, which outlives the envelope's own expiry:
  when it is stored, when it arrives already stored or already expired, and
  when an older version sharing the database stored it without a mark (every
  look at the conversation reads its unmarked rows that start like an
  envelope, also while this Hub runs). Every later event there is sealed:
  messages, edits, reactions and deletes, whatever the send switch says. Main
  refuses an own plain DM in a marked conversation (`e2e_required`); the
  renderer then reads the state again and sends it sealed, or sends nothing.
- **The send switch** `qchatE2eDmSend` (`src/constants/featureFlags.ts`):
  `'off'` never starts encrypting a conversation; `'when_ready'` starts once
  the peer used at least one stream in it in the last 30 days and every one is
  ready (Saved Messages: your own streams); `'always'` seals at once, even
  before the peer's key is known (a message then waits for it, see "No key
  yet"). With none of this, a DM goes plain with `e2eReady`.
- **When main can't answer**, nothing is sent (never "plain" by default).
- **The peer's key**: the caller's, then the one on the peer's newest stored
  DM (checked against the address; in a conversation that encrypts but holds
  none of their DMs any more, the one on their newest stored group event),
  then Core (`getPublicKey`), asked only when sealing. A key Core gave that
  isn't the peer's is asked for again next time. For Saved Messages, your own key. A key that isn't the peer's
  is refused; the conversation key comes from `getReticulumDmKey`
  (`src/lib/reticulum/e2eDmKeys.ts`), which also hands it to main so main
  opens the sent copy and the replies.
- **Opening a conversation that encrypts** derives its key too
  (`useReticulumDirectChat`), with the peer's key main gives for it (from
  their stored events; the node is asked nothing), and again after a lock or
  another account, since the keys are dropped then. So its envelopes open
  without waiting for a new message, also where the DM list's pass found no
  peer key. When main holds none of the peer's events (a DM-only contact whose
  DMs have all expired here), there is no key to derive from until the next
  send, which asks Core; until then your own sealed messages there show
  "Waiting for the key". A failure there shows nothing; sending handles its
  own.
- **No key yet**: a DM that would be sealed waits in ChatDirect's outbox
  ("Waiting for <name>'s key", with Cancel), retried every 15 s and whenever
  the conversation changes, sent in order once the key is known, while the
  DM panel is open (it is dropped when the panel closes, and its notice says
  so). A message written while others wait goes out after them. It is never
  sent plain.
- **Size**: main takes at most 32 KiB per DM payload, envelope included. The
  composer checks the sealed size of the text and the edit's data before
  sending, and `publish` checks the exact payload (with file manifests)
  before signing; both say "This message is too long to send".
- **Both signatures** (`signature` with the stream, `legacySignature` without)
  cover the envelope string; `expiryDurationMs` stays readable on a sealed
  message, with exactly the plain value (0 for none).
- **Main** refuses a DM whose payload is a JSON object with an `e2e` field but
  isn't a canonical DM envelope (a group envelope, another version, a
  near-miss), on top of the 32 KiB cap and the expiry rule.
- **What people see**: "End-to-end encrypted" in the DM header while the next
  DM there would be sealed (its tooltip says photos and files aren't
  encrypted yet: attachments stay plain Reticulum resources until encrypted
  attachments), and a "Not encrypted" mark on plain DMs in such a
  conversation (`reticulumNotEncrypted`, set after the payload's own fields;
  for an edited message, from the edit shown).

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
