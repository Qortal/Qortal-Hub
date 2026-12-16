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
- **Admins-only channels**: a channel an envelope made admins only reads as
  `readMode: 'admins'` in main's channel lists whatever its row says (another
  version's write, a snapshot), and main publishes there only events sealed
  with the admin key: a group key envelope, or a plain event (a Hub whose
  record of the group is stale would decide plain), is refused. Settings
  events may open it to members again.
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

**Older private-group payloads.** Before `5673f3ca`, private-group messages
carried an `encryptSingle` payload sealed with the group key (base64 that names
its key number). Main opens them with the group key list
(`electron/src/reticulum-chat-legacy-group-payload.ts`, every shape
`decryptSingle` reads, with and without the entry's `nonce`; the keys with the
named number first, then the rest) and gives the renderer copy the same fields
as for an envelope: `opened` with the message's JSON in `openedPayload`;
`waiting_key` while no group key is held, or while the keys held are all
numbered below the one the payload names (main then asks the renderer for
that key, as for an envelope, and shows the message once it comes);
`unreadable` once a key with that number is held and no key opens it. A
payload longer than 64 KB (`LEGACY_GROUP_PAYLOAD_MAX_CHARS`) isn't taken for
this format and stays `plain`. Reading only: nothing is sealed in this
format. `channel_*` and `category_*` events in it stay `plain`, as before.
The renderer treats such a payload like an envelope (`isLegacyGroupPayload`
in `reticulumPayloadState`), so it is never shown as its raw text. Search
shows its text only to an account on this PC that opened it.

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
  locked: the renderer sends none then, and main refuses them. A group key
  entry may say a current admin's file holds it (`heldByCurrentAdmin: true`,
  below); main keeps that in memory only, to choose which key a full list
  lets go.
- `onKeysNeeded` tells Hub's window that main stored an envelope naming a key
  number above the highest it holds for that list, or (with `fingerprint`,
  the envelope's `kf`) a key it doesn't hold under a number at or below that:
  a current admin's new key can share a number with a former admin's kept
  key, or sit in a gap below it. Main asks at most once per list every 3
  minutes for each of the two (limits keyed by group and list, whatever the
  number or fingerprint, so envelopes naming made-up keys can't make it ask
  more), never while locked, and never for the admin key list of a group
  the account doesn't admin. The fingerprint goes to Hub's window only:
  nothing on the wire, no signed field.
- `getE2eGroups()` and `markE2eGroup(groupId, reason)` read and set the
  record that a group encrypts (`rchat_e2e_groups`, shared by every account
  and Hub on the PC, never removed). Hub sets it when a group's merged key
  list has an entry with `recipients`, or a validated key notice came, and
  main sets it when it stores a group envelope. The first reason is kept,
  except that storing a group envelope always makes it `envelope_stored`
  (also at start and after another instance's notification, for groups that
  hold sealed rows a version keeping the first reason wrote); the read lists
  those groups too (`envelopeStoredGroupIds`, the loader's
  `envelopeStored`). A failed read is kept apart from "not marked"
  (`getE2eMarkedGroupsResult`). The loader reads the record at sign-in (also
  while no private group is known yet), when a load starts and the last read
  is a minute old, within seconds again while it has never been read (5
  seconds, then twice as late up to a minute), when main becomes ready, when
  main asks for a key, and when a sealed group event (scope `g` or `a`)
  reaches the window for a group the record doesn't list as
  `envelope_stored` yet (`subscribeGroupEnvelopeEvents`; at most once per
  group every 10 seconds). Each read goes into every list's state at once.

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
- Hub also remembers, per account and list, which keys it has seen and when
  it first saw each (`groupKeySeenStore.ts`): fingerprints only, never a key,
  and "when" is a count of the loads that brought a new key, never a clock (a
  clock set wrong and corrected can't make an old key look new). Every load
  of the list feeds it (chat, Q-Apps, a publish), current and kept files
  alike, and keys first seen in one load share its number. With each new
  key it also keeps the publish time of the file that brought it (of that
  load's files holding the key, the earliest), set once and never changed
  or filled in later; a key without one (recorded before Hub kept these
  times, or brought by a file whose time wasn't known) ends no wait. A list
  at the most keys allowed, each with its time, still fits the account's
  record. It is kept on this PC only, in the same storage as the kept files,
  and like them it isn't cleared on sign-out. A key that has a number keeps it
  (forgotten, it would count as new when sent again). At most 16,384 keys per
  list, more than an account's kept files can hold together (about 11,000): a
  load whose new keys would pass it records none of them. At most 1 MiB per
  account: a write above it first drops the lists of groups a successful read
  of Core's list says the account isn't in, oldest first, never the list being
  written (such a group's list starts afresh if the account comes back, as on
  a first load); when that isn't enough, or Core can't say, the write is
  skipped. A key a load couldn't record (or whose write failed) gets no
  number: it ends no wait, and where it is a former admin's key its order is
  taken as unknown (below). So on a list whose record is full (only files of
  thousands of keys from an admin of the time get there), or for an account
  whose own groups fill its record, a wait can last for good on that Hub (an
  open question for the devs). A Hub's first load sees every key at once, and
  so does the first load after this record came to a Hub that already kept
  files: nothing seen in that load counts as newer than anything else seen in
  it.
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
  the list doesn't cover this account, couldn't be checked, has no file or has
  no sending key (its newest key held only in a former admin's kept file);
  when main passes on a validated key notice (IPC
  `reticulumChat:groupKeyNotice`, through `subscribeGroupKeyNotices` to the
  loader's `groupKeyNotice`; below); and
  when main names a key number above the highest it holds, or a key by
  fingerprint (at most once per group every
  3 minutes, a request inside that window waiting for its end, then every 2
  minutes for up to 30 minutes until a current admin's file holds that number
  or a higher one, or that key under that number: a former admin's kept key
  isn't the key looked for; at most 16 keys by fingerprint per list, the
  oldest dropped). A number or key held here is handed to main again. At
  most 3 loads run at a time. While Hub is locked it loads nothing and holds
  no opened key, and every list is `loading` until it is loaded again; a
  sign-out or another account drops everything.
- Each list is handed to main whole, in its own call, at most 1,024 keys (all
  main keeps per list): the keys a current admin's file holds first, each
  marked so (`heldByCurrentAdmin`), the key that seals chat first of all;
  then the others (a former admin's kept keys), highest first. A full list
  in main lets a key the latest hand-over didn't mark go first, lowest number
  first (a key that hand-over left out counts as unmarked), and never lets a
  marked key go for an unmarked one. So the key that seals reaches main
  however many kept keys are above it (it can be numbered below them,
  below). With more than 1,024 keys in current admins' files, the lowest of
  them aren't handed over, and main can't open what only they sealed (as
  before); the key that seals always is. The mark is for main's memory only:
  it is never put in a key file, an envelope, a signed field or main's
  database. A load that couldn't check the list (Core or the search didn't
  answer) and keeps the state found before also keeps the keys handed over
  before: it opened only the kept files, so handing those over would unmark
  the key that seals. A hand-over main refuses (Reticulum chat starting, the
  account not registered there yet) is tried again every 15 seconds, 8 times,
  and again when main says it is ready.
- Key states per list: `loading`, `covered`, `not_covered`, `no_key` (no file,
  and the group is known not to encrypt; for both lists) and `error`: a failed
  check (Core or QDN didn't answer, no admin has a name, a newer key file than
  the one last read couldn't be read, or no file was found while the group's
  record couldn't be read), or `no_file`: every search succeeded and found no
  file in a group that encrypts (its key is missing, not unchecked). An error
  is never taken for "no key". A group key entry with `recipients` records
  the group as encrypting.
- Requests have time limits (20 s for the admin list and the search, 60 s for
  a download, body included), and a file larger than 16 MiB of base64 isn't
  read. A file whose recipient count doesn't fit its size is refused before
  any decryption is tried. Kept files: at most 256 KiB each and 1 MiB per
  account.
- The chat gets the selected group's states (`groupKeyState`), also while
  its privacy isn't known yet: a group this PC records as encrypting whose
  lists aren't loaded (Core's group list not in yet) has the record alone, a
  `g` state with `recordOnly` (Find groups never calls a group encrypted from
  that alone). For a group that encrypts, a failed check is said once, by
  the chat's composer notice ("Couldn't check the group key" with Retry). A
  missing file, found by a search that succeeded, isn't a failed check: the
  header (with the switch on), the composer notice and the admins' key prompt
  say so; an admin gets Retry and the button that makes the first key,
  members "Notify the admins". The old key panel
  (`groupSectionUsesSecretKey`) still never covers Reticulum chat.

### Adding a key

- Any admin may publish the group key or the admin key: the publish checks
  with Core that the signed-in account is an admin (`assertSignedInGroupAdmin`,
  `src/encryption/encryption.ts`); the window's word isn't used.
- Every publish adds a key (`publishGroupKeyUpdate`,
  `src/components/Group/groupKeyPublish.ts`): it reads the merged list again
  right before publishing and carries every key in it, the keys known only
  from kept files included. A read that fails stops it; it is never taken for
  "no key yet". So does a file this account kept that didn't open this time
  (`keptUnread`: its keys would be dropped or numbered over; with no current
  admin's file the list is then "couldn't check", never "no file"). When a
  current admin's file other than the newest didn't download or open
  (`partial`), the list is read once more (only that file is fetched again);
  if it still doesn't read, the new key goes on what opened and the
  publisher's name is logged: the newest current admin's file opened, so
  every key older Hubs read is carried, and a file nobody can fetch can't
  hold up every key update. Its keys come back into the list (and the next
  file) once it reads; a number it shares with the new key is a collision
  (below). Keys only kept files hold (their only publisher stopped being an
  admin) are a base like any other: a new key goes on top of them.
- One publish at a time per account, group and list (`busy` otherwise):
  two at once would read the same list, give two keys one number, and the
  later file would replace the earlier on QDN. For the same reason the next
  one waits until the list read holds this account's last key for it (by
  fingerprint, under any number), or 10 minutes pass: a key file's new
  version reaches the search only once its transaction is confirmed. This
  holds for the admin panel, the prompt and `REENCRYPT_GROUP_KEYS` alike.
  `REENCRYPT_GROUP_KEYS` takes its cooldown before anything is awaited (and
  gives it back when nothing was published). An admin without a registered
  name (a key file is published under it) is refused before the member list
  or any member's public key is read; the group's key files and Core's
  admin list have been read by then. The key prompt doesn't offer the
  button and tells them to ask an admin who has one.
- Each key is carried exactly as the newest current admin's file holds it (a
  key only kept files hold, as the newest of them does), so the file older
  Hubs read keeps every key they read today as it is; a copy from a former
  admin's kept file never adds or changes a field of a key a current admin's
  file holds (also when merging for reading). Earlier keys go without their
  own `recipients`: only the newest key lists them, so the file grows by one
  entry per update, not by a member list.
- The new key is numbered one above the highest known and is
  `{ messageKey, recipients }`: the addresses it is sealed for (every member
  Core lists and the publisher; for the admin key, every admin Core lists).
  It never has a `nonce` field. Two keys under one number are both kept: the
  one a current admin's file holds keeps the number, the other goes above the
  highest (once: a key already in the list under another number isn't moved
  again), and the new key above that.
- When the usual numbering (one above the highest number known, a key moved
  above the highest included) would pass the highest number allowed
  (999,999,999) and only a former admin's kept keys hold the numbers at the
  top, the new key goes above the highest key a current admin's file
  holds instead (`keyListForPublishAtLimit`): the keys that would be moved
  (the second key of a shared number), then the new key, each take the next
  number no known key uses. Kept keys numbered below the new key are carried
  as usual; the kept keys numbered above it are left out of the new file.
  They stay in the kept files, so Hubs that kept them still open what they
  sealed; members whose Hubs never had them can't. The new key then seals on
  every Hub (below). Where a current admin's own file holds the highest
  number allowed, nothing is published ("no new key can be added", an open
  question for the devs); so too where a current admin's key under the top
  number would have to move past it. A list whose only keys are a former
  admin's, none numbered below the new key (nothing to carry), isn't
  published either; it isn't a number limit, so it is logged and shown as the
  generic failure, as anything else that throws during a key update is.
- A first key is made only when every search succeeded and found no key file
  and this account keeps no key of the list (`no_file`), whatever this PC
  records about the group: in a group that encrypts, messages wait for a key
  (sealed events still record a group, and nothing goes out plain because of
  one), and any admin can make it. A failed or partial read never leads to a
  first key: a search or admin list that didn't answer, no admin with a
  registered name, a kept file that didn't open (`keptUnread`) or a newest
  current admin's file that didn't read all stop the publish, so a first key
  never goes over a file that may exist. The record isn't read for it.
- After the publish: a signed Reticulum key notice (`f` a first key, `n` a new
  one) and, for the group key, the legacy notices as before (`'4001'` for a
  first key, else the new-key notice sealed with the newest admin file's own
  list).
- New data is sealed only with a key a current admin's file holds: the
  highest one (`sendingEntry`), or, past a former admin's kept key, the one
  that ended its wait (below; `chatSendingKey`). A key known only from a
  former admin's kept file opens data and is carried into new files. The
  loader hands chat's key to `src/lib/reticulum/e2eGroupKeys.ts` after every
  load whose newest current admin's file opened; when that file isn't sealed
  for this account (or a newer file couldn't be read) there is no sending
  key, since an older file's key may already have been replaced.
- The sending key is withheld while a key only kept files hold (files no
  current admin publishes) is numbered above every key in the current
  admins' files (or no current admin's file holds a key at all), or has the
  highest current key's number and was first seen on this Hub after it, and
  no current admin's key has ended that wait (`chatSendingKey` in
  `groupKeyUnion.ts`): the list's state says
  `sendingKeyWithheld: 'newest_key_not_current'` and the loader sets no
  sending key (the copy held before is zeroed). Chat seals nothing then,
  neither with the kept key (a former admin's) nor with the current one (a
  member the newer key left out may hold it). A current admin's key ends the
  wait, whatever its number, when no such kept file holds it (by
  fingerprint, under any number), a current admin's file published after
  every such kept file holds it (the same time doesn't), and this Hub first
  saw it after it first saw every withholding kept key (the same load
  doesn't), in a file published after every such kept file (the file that
  first brought it here; the same time doesn't). The highest such key
  seals. So a key this Hub already knew when the kept key came, sent again
  (a 3.0.x admin's re-encrypt of an older file, an admin publishing his own
  older keys again under his name), never ends the wait, whether or not the
  kept file holds it; nor does a key this Hub first saw after the kept key but
  in a file published before it (an older file of an admin who is an admin
  again), sent again in a newer file, when this Hub read that older file in
  the load that first brought the key. Only the files a load read count, and a
  key's first time never moves later: an older file this Hub didn't read in
  that load (its download failed then, it isn't sealed for this account, or
  its publisher published it again under the same name before this Hub read
  it, which leaves only the newer version to find) gives the key no earlier
  time, so a newer file sending the key again ends the wait (an open
  question). Where a first sighting or its file's time isn't known (the record
  couldn't take the key, or recorded it without a time), the rule is taken the
  safe way: that key ends nothing, a kept key under the highest current key's
  number withholds, and while a withholding key's sighting or a withholding
  file's time isn't known nothing ends the wait. A current
  admin's file that holds the kept file's top key itself (sent again, as a
  3.0.x admin's re-encrypt of the then newest file does) makes that key
  current, so it seals as before (a question for the devs). A later kept
  file above the new key (its publisher was an admin again, published, and
  was demoted again) brings the wait back. It is decided where a load named
  the newest key: an opened list, or `not_covered` with a newer kept file
  (`newerKeptFile`); a list that couldn't be checked, or a `not_covered` one
  without a newer kept file (whose newest current file, unreadable here, may
  hold a higher key), stays as it is. Only admins whose Hub keeps that file
  know of it, and only they see the prompt (`newest_key_not_current`), while
  the wait lasts; members get a wait that says a current admin makes a new key
  in the group's admin panel, with "Notify the admins" (whose notice tells the
  admins the same). An admin whose Hub never kept it isn't asked, but its new
  key ends the wait on members' Hubs too, numbered below the kept key or under
  the same number (a different key). Two keys under one number are both kept,
  here and in main, and main opens an event with the key its envelope names
  (`kf`), trying that number's other keys only after it. An event under such a
  key that main doesn't hold yet makes main ask for that key by fingerprint
  (above), so it is looked for every 2 minutes until it comes. The state's
  `currentKeyNumber` stays the highest key a current admin's file holds (also
  while withheld, and when a lower-numbered new key seals). A key named only
  by a notice (`awaitingKey`) never withholds or ends anything. A kept key
  at the highest number allowed doesn't stop key updates: the new key goes
  below it and leaves it out (above). `ENCRYPT_QORTAL_GROUP_DATA`
  keeps sealing with the highest key a current admin's file holds (a
  question for the devs); its kept list is read again when the loader's
  `currentKeyNumber` is above the list's key, since no sending key names it
  then.
- A validated notice about a key above the highest key a current admin's file
  holds (`currentKeyNumber`, which can be above the key chat seals with) makes
  the list's state say so (`awaitingKey`, 2 minutes, or until a current
  admin's file holds that number), holds the admins' key prompt back for 10
  minutes, and loads the list at once (a notice at most once per list every 3
  minutes: one inside that window loads it at the window's end, or within 30
  seconds while the list waits for a key). While the wait lasts, the list is
  loaded again 30 seconds after each load ends, so a file that reaches the
  node after the first look still ends it; then every 2 minutes until a
  current admin's file holds it. A group key notice records the group as
  encrypting; a first key's (`f`) only once a load finds a key file, or
  finds no admin with a registered name. While an admin has a registered
  name, a publish that never lands leaves no record; with none, no file can
  be found, so the notice alone records the group (see the group with no
  admin's name under "Encrypted group messages"). If saving that first-key
  notice fails while no admin has a registered name, the loader retries
  on later loads. Messages keep waiting even after the notice timer expires
  while the loader still has that pending notice and cannot check the file.
  Notices can't keep a list
  waiting: each key number is acted on once, only up to 16 above the highest
  known, a list waits at most 4 minutes in any 10, and a running prompt hold
  isn't made longer. A key this window published is waited for the same way
  (the publisher's own notice doesn't come back to it), and its list is loaded
  at once. While a group key this window published is waited for
  (`awaitingKey.own`), the group counts as encrypting, first key included:
  its messages wait for that key rather than go out plain. It is recorded
  only once a load finds the file (its entry lists recipients); if the wait
  ends first, nothing is recorded and the group is as it was.
- The admins' prompt (`GroupKeyPrompt.tsx`, rules in `groupKeyPrompt.ts`)
  compares the newest key's `recipients` with Core's members (or admins) as
  sets; for a key from an older Hub, its sealed-for count, and members who
  joined after it. An admin key that lists someone no longer an admin asks for
  both keys while the group key's newest file is no newer than the admin
  key's; once asked for, the group key stays asked for until a newer group key
  file is loaded, also after the admin key alone was updated. An admin key
  update that leaves out an address the replaced admin key was sealed for
  keeps the group key asked for the same way (`publishGroupKeyUpdate`), when
  the group key's newest file is no newer than the replaced key's, wherever
  the update was published from: the admin panel too, while the group's chat,
  where the prompt shows, isn't open. The window remembers this for the
  signed-in account; a restart forgets it. It also asks for a new key while
  chat waits because the newest key known is in a file no current admin
  publishes any more (its publisher was demoted or left, or their name
  changed): "the newest group key is no longer published by a current admin".
  Only admins whose Hub keeps that file see it, and it goes once any current
  admin's newer key ends the wait. An admin the newest current file doesn't
  cover is asked to ask another admin, unless a newer file it kept (whose
  publisher is no longer found) holds the highest key known: that admin holds
  every key it had and may publish, carrying them all (`newerKeptFile`; keys
  only the older current file holds, which it can't open, aren't carried, and
  other Hubs keep merging them from that file). In a group this PC records as
  encrypting where every search found no group key (state `error`, reason
  `no_file`, which only a search that succeeded gives, and a failed reload
  turns into "couldn't check"; or `no_key` when the group was recorded after
  such a load), any admin is asked to make the first one: "this group is set
  to encrypt, but it has no group key yet". One click publishes, the fee shown
  (`GroupKeyPublishButton.tsx`); an admin without a registered name is told to
  ask an admin who has one, as for every key. A missing admin key isn't asked
  for here: it is made where it is needed (an admin-only channel or message).
- Q-Apps: `ENCRYPT_QORTAL_GROUP_DATA` and `DECRYPT_QORTAL_GROUP_DATA` use the
  merged list (`src/qortal/qappGroupKeys.ts`): one load per list at a time,
  shared by the requests that come meanwhile, opened files reused by version,
  a list kept 20 minutes when it loaded as `ok` and a minute otherwise, a
  number the list still lacked not read again for a minute. Data none of a
  kept list's keys opens has the list read again once, when it was read a
  minute ago or more (another admin may have published a key since, also
  under a number the list holds). Decrypt tries the
  keys this account holds whatever the list's status (the status is the
  answer only when none opens the data): every key with the number the data
  names, then at most the 1,024 highest others (as many as main keeps), the
  data decoded once and the window given time every few MB tried. Encrypt
  seals only from an `ok` list. A publish from this Hub drops the Q-Apps'
  copy of that list, and a newer key the key loader holds (its sending key),
  knows a current admin's file holds (`currentKeyNumber`, never a former
  admin's kept `keyNumber`) or waits for (`awaitingKey`) has the list read
  again before sealing (at most once a minute); while the list still lacks a
  key the loader waits for, encrypt answers "getting the new group key"
  until it comes or the wait
  runs out. An entry that carries a `nonce` (2024 files) is used to seal
  only as before, from the newest admin file's own list. Q-Apps may not
  publish under either key file identifier. The group ID is taken as a number however it is
  written (one list, one `REENCRYPT_GROUP_KEYS` cooldown).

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
  yet"). With none of this, a DM goes plain with `e2eReady`. Hub ships
  `'when_ready'`.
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

## Encrypted group messages

How a Hub sends Reticulum Q-Chat events in a private group
(`ChatGroup.publishReticulumGroupChatEvent`, `src/components/Chat/groupE2eSend.ts`,
`groupE2eScope.ts`, `groupE2eSendPolicy.ts`).

- **When a group encrypts**: with the send switch `qchatE2eGroupSend` on,
  when the group's newest group key entry lists its `recipients` (an updated
  Hub published a key for it), or this PC records the group as encrypting
  (`rchat_e2e_groups`, any reason), or while it waits for a group key this
  window published (until a load finds its file, at most 2 minutes). With
  the switch off, only when sealed events of the group were stored on this
  PC (the record's reason
  `envelope_stored`): off never starts encrypting, and a record from a key or
  a key notice alone doesn't start it, but a group that already encrypts
  keeps encrypting. Groups with only older key files stay plain; their admins
  see "Turn on encryption" (with the switch on, a member the newest of those
  files leaves out waits all the same: below). Public groups are always
  plain. Hub ships the switch on.
- **Never plain once a group encrypts.** When a message can't be sealed yet
  (privacy not known yet, the key list loading or not checkable, no key file,
  this account not in the newest key, no admin key for an admins-only
  message, Hub locked), nothing is signed or sent: the composer keeps the
  draft and says why, with the one action that helps. A reaction that would
  wait for anything but a newer key on its way isn't queued, and a snack
  says why; for a newer key it waits at the seal point, as a message does.
  A message or reaction already queued decides when its turn comes, with its
  own group's state (also once another group is open); if it must wait
  then, the queue tries it at most twice more, a moment apart, and shows it
  as not sent. The "Admins only" mark
  stays on until its sender turns it off (or the channel changes with an
  empty composer): while the admin key can't seal, the message waits rather
  than go to everyone. Taken with its draft into a group that doesn't
  encrypt, the mark refuses Send there ("admins-only messages can't be sent
  here"; turning it off sends to everyone), as does an edit of or reply to
  an encrypted message: the seal point never sends those plain. An event in
  a channel this group's channel list
  doesn't hold yet (it is reloading after a group switch) waits as well,
  since its read mode isn't known. After a key notice
  names a newer key, new messages wait up to 2 minutes for it ("Getting the
  new group key…", or "Getting the new admin key…" for an admins-only
  message, and if the send's own wait runs out first, that key "didn't
  arrive in time"), then go with the newest key held. A member whom the
  newest key file doesn't name can't send: the newest key isn't known to it
  (the loader sets no sending key then), so it waits with "Notify the
  admins". With the send switch on this holds whether or not the group is
  recorded here: the file that leaves the member out may be an updated Hub's
  key that turned encryption on, and only those in it can tell (nothing is
  sent plain). Where it can't be told whether the group encrypts,
  nothing is sealed either: an admins-only event waits for the group key
  too, though the admin key may be held, since a sealed event of either
  scope records the group as encrypting on every updated Hub that stores it
  (no admin chose to turn it on). Hub looks for that key every 2 minutes
  there, as in a group that encrypts: an admin on an older Hub sends no key
  notice. The cost, accepted: in a group with only older key files, a member
  who joined after its last key can't send with the switch on until an admin
  makes a new key. With the switch off nothing changes there (an unrecorded
  group stays plain, as before encryption).
- **No key file found** (`no_file`, after a successful search: a failed or
  partial read is "Couldn't check", never this): an admin gets the button
  that makes the group's first key ("Turn on encryption", its fee on the
  button) beside Retry, whatever the group's record says, wherever the chat
  waits for it: the header (with the switch on), the composer notice, a
  thread's reply box and Q-Land's status line. Members are told an admin
  needs to make the key, with "Notify the admins" (the `r` note: a member
  waits for the group key). This is the way out of a group recorded as
  encrypting (a sealed event was stored here) that has no key file.
- **The newest key is no longer published by a current admin**
  (`newest_key_not_current`): when the highest key known is held only in a
  key file no current admin publishes (kept here: a former admin's, or one
  whose publisher's name has since changed hands), above every key in the
  current admins' files, that list has no sending key (the loader's
  `sendingKeyWithheld`). Every send with that list waits, before any other
  key rule, in a group that encrypts (with the switch off: one whose sealed
  events were stored here; an unrecorded group stays plain), until a current
  admin makes a new key, whatever its number: one no withholding kept file
  holds, that this Hub first saw after the kept key, in a current admin's file
  published after every withholding file ("Group keys" above has the whole
  rule); a key sent again never ends it. The kept key never seals new data
  (only current admins' keys do), and the lower current key doesn't either
  (the newer key may have left out someone who holds it). An admin who can put a
  new key on top (the newest current admin's file covers them, or a newer
  file they kept holds every key to carry over) gets "Update the group key"
  (or "Update the admin key" for an admins-only send) in the notice and in
  Q-Land's status line. Members, and admins who can't, are told a current
  admin makes a new key in the group's admin panel, with "Notify the admins":
  only admins whose Hub kept the former admin's file get the key prompt, so
  where none did, the notice the admins get from "Notify the admins" says
  that a new key is made in the group's admin panel; on the admin key list,
  an admin who can't is told another admin can add them to the admin key,
  with no "Notify the admins" (its `r` note says only that its sender waits
  for the group key).
  Q-Apps' `ENCRYPT_QORTAL_GROUP_DATA` keeps the key it picks today, as on
  develop: a question for the devs.
- **An admin without a registered name** can't make a key: a key file is
  published under a name, and the publish refuses without one. Where the
  button that makes or updates a key would be (the header, the composer
  notice, a thread's reply box, Q-Land's status line, "Create the admin
  key"), such an admin sees what members see, is told a registered name is
  needed and to ask an admin who has one, and gets "Notify the admins", as
  the admins' key prompt does (not where the wait is for the admin key: the
  note names only the group key). While the account's name isn't known yet,
  the button shows.
- **The key**: the highest key a current admin's key file holds
  (`getGroupSendingKey`, a copy zeroed after sealing); keys known only from
  kept files open older messages but never seal new ones.
- **The seal point**: the sender works out the event's channel ID as main
  signs it, then seals today's payload string with `sealPayload` for the
  event's group, channel, ID, author, type and scope, hashes the envelope and
  signs it. The signed author must be the account it was sealed for, or
  nothing is published. Main gets only the signed event; the sender's own
  copy in the chat carries the opened payload locally.
- **Scopes**: messages, edits, replies, reactions and deletes in a channel
  members read use the group key (`g`). The admin key (`a`) seals a message
  an admin marks "Admins only", anything that targets an admins-only message
  (an edit or delete keeps its message's scope), and everything in a channel
  only admins read. Channel settings are sealed for their new readers (made
  admins only: `a`; opened to members: `g`); archive, restore and reorder of
  an admins-only channel use `a`; a category only admins see uses `a`, any
  other `g` ("Admins only" below). The built-in `general`
  and `qortal-land` channels can't be made channels only admins read, but an
  admins-only message there is still sealed with `a`. A thread reply takes
  its root's scope, kept once known, also after the root is deleted or has
  expired while the thread is open. Without the admin key, admins see
  "Create the admin key" (in place of the "Admins only" choice, or in the
  composer's notice while a message is marked), and no channel is made
  admins only: nothing falls back to the group key or to plain.
- **Mentions**: the mention hashes of a sealed event, and its `user` mention
  targets, are keyed for that event with the key that seals it
  (`keyedMentionHash`), so only members can tell who is mentioned. Plain
  events keep today's hashes.
- **Expiry**: a sealed message carries `expiryDurationMs` only when its
  sender chose one (0 for never), and otherwise `expiresInMs` with the
  channel's expiry when it was sent (0 for none), for Hubs that can't read
  the channel's settings. A sealed `channel_*` event carries the
  `expiryDurationMs` its plain payload has (create and update write the
  channel's expiry, 0 for none). Edits, reactions, deletes and categories
  carry none.
- **The automatic welcome** a new member's Hub posts waits until that member
  holds the group key; it is never sent plain in a group that encrypts. With
  the send switch on, a plain welcome in a private group goes only where the
  key list covers the joiner or no key file exists, so it also waits where
  the newest key file leaves the joiner out (`groupWelcomeMayGo`).
- **Q-Land chat** (`src/components/QortalLand/qortalLandChatPublish.ts`,
  `useQortalLandGroupSend.ts`) is a group message in the built-in
  `qortal-land` channel and follows the same decision (`decideGroupSend`,
  always the group key: Q-Land is never admins only). A sealed Q-Land message
  carries `expiresInMs` with the channel's fixed one-day expiry. A send that
  can't be sealed yet signs and sends nothing: the text stays and the chat
  panel says why (a member the key leaves out gets "Notify the admins"; where
  no key file was found an admin gets Retry and the button that makes the
  group key, a member "Notify the admins"; where the newest key is no longer
  published by a current admin, an admin who can gets "Update the group
  key"; an admin without a registered name gets "Notify the admins"); after a
  key notice it waits for the newer key as other messages do.
- **Size**: the composer's size meter counts the envelope when the message
  would be sealed.
- **What people see** (coverage states only with the send switch on): "End-to-end
  encrypted" under the group's name, or "Not encrypted yet" (admins: "Turn
  on encryption") where the key list covers this account or no key file
  exists; "Waiting for the group key" where the newest key file leaves this
  account out, recorded or not (its tooltip says only that sending waits:
  where it can't be told whether the group encrypts, others may still send
  plain); "No group key yet" (admins: the button that makes the group key)
  where no key file was found in a group that encrypts; for a member the
  newest key leaves out, in a group that encrypts, in place of the composer,
  "You'll be able to read and write here once an admin adds you to the group
  key" with "Notify the admins" (where it can't be told whether the group
  encrypts, the composer notice instead: "You'll be able to write here once
  an admin adds you to the group key", as new messages may be readable);
  other waits as a notice above the composer; the same in a
  thread's reply box, worked out with the thread's root's scope (Send
  refused, the reply kept; "Admins only" said for a reply under an
  admins-only message); after "Turn on encryption" or "Create the admin key"
  succeeds, the button says the new key is coming ("Getting the new group
  key…") and offers nothing until it is loaded or 10 minutes pass (the
  prompt's hold), so a second click can't pay for another key; "Admins
  only" badges on admins-only channels, in the channel header and on
  admins-only messages; "Not encrypted" on plain messages in a group that
  encrypts. Non-admins never get an admins-only event shown. A chat left open
  after the account was removed from the group (its group list no longer
  has the group this view showed it in) says "You're no longer a member of
  this group, so you can't send messages here." in place of the composer, and
  sends nothing and marks nothing read (main refuses both for a non-member).
  In a narrow chat the composer's actions (the send controls, "Admins only",
  an admin's key button) go to a line of their own rather than squeeze the
  message editor (at least 240 px, or the whole row).
- **When it can't be told yet** (`groupEncrypts` answers null): a private
  group with no key state yet, or whose record of encrypting groups couldn't
  be read, or (switch on) whose key list is still on its first load or
  couldn't be checked (network, or a kept file that didn't open: a failed
  check is never taken as "no key") or whose newest key file leaves this
  account out (that one waits for the group key whatever the scope, "Notify
  the admins", not "Couldn't check"), or (switch off) that is recorded but
  whether its sealed events were stored here can't be read, waits ("Checking
  the group key…" or "Couldn't check the group key" with Retry; with the
  switch off also where the newest key file leaves this account out). None
  of these seals, admins-only events included. A group of
  unknown privacy waits only with the switch on or when sealed events may
  have been stored here (the record alone tells, before Core's group list is
  in: messages, edits, replies, reactions, deletes, settings, the welcome
  and Q-Land chat all wait then). With the record not read at all, a group
  of unknown privacy stays as the policy says for no record (plain with the
  switch off): main answers no read only while its chat isn't running, when
  nothing can be sent either, and the read is tried again within seconds.
  With the switch on, a private group none of whose admins has a registered
  name, not recorded as encrypting, is plain, like one with no key file,
  while nothing here says a key exists. No name now doesn't mean no key was
  published: a key file stays up under a name its admin sold or gave away.
  So a key kept here that lists recipients still turns it on, and so does
  an admin's first-key notice: no file can be found for it, so the load
  after it records the group as encrypting, and it waits as "couldn't
  check" until an admin with a name makes a key (while the notice's own
  wait runs, it waits already). A kept file that didn't open makes it
  "couldn't check" too (`groupE2eKeyLoader.ts`). The costs, accepted: a
  member who has seen none of these sends plain there, and one whose
  notice's file never landed can't send until an admin with a name makes
  a key.
- **A group that starts encrypting here** (switch off: its first sealed
  events are stored on this PC) stops sending plain as soon as the window
  sees one of them, or main asks for its key: the record is read again then,
  not at the next key load.
- **The marks in a message** (`MessageItem`): "Not encrypted" only on a plain
  Reticulum group message the chat marks (`isNotEncrypted`), never on an
  envelope, a DM (DMs have their own mark) or a calendar reminder shown in
  the chat. "Admins only" only on an envelope sealed with the admin key
  (`e2eScope` `a`, opened or still waiting): a plain payload can't make itself
  look admins only. A message whose key hasn't arrived says "Waiting for the
  key to show this message"; one no held key opens, "This message can't be
  opened".
- **"Create the admin key"** is offered to an admin whom the group key covers
  when no admin key file was found, and who has a registered name; any other
  admin without the admin key is told another admin can add them (or that a
  registered name is needed). "Notify the admins" isn't offered there, nor
  beside the key prompt's "ask another admin" for the admin key alone: its
  `r` note tells the admins that its sender waits for the group key, and
  with no admin's Hub reached it also asks the owner for a new group key.
- **Admins are told who waits for the group key**
  (`useGroupKeyWaitingNotifications`, `groupKeyWaiting.ts`): an admin's Hub
  checks each private group it administers whose newest group key covers it,
  every 5 minutes and at once when the group's keys, its prompt hold or the
  account's admin groups change. It compares Core's members with the newest
  key as the key prompt does (`members_waiting`): the members it wasn't
  sealed for, or with a key from an older Hub, those who joined after its
  file (a shortfall in its sealed-for count that no late joiner explains is
  counted without names). The waiting members are named, by name or
  address, in one bell entry per group ("Alice, Bob and 3 other members are
  waiting for the group key in G", with the first three's pictures); a click
  opens the group, where the key prompt is ("Update the group key", or, for
  an admin without a registered name, to ask an admin who has one). The key
  prompt lists the same members under its reason, each with their picture
  and name or address (`GroupKeyWaitingMembers.tsx`; five, then how many
  more). The entry changes as people start or
  stop waiting, and goes once nobody waits or the account can no longer
  update the key (no longer an admin, or a new key leaves it out); it stays
  while the keys reload (Hub locked). A pop-up comes only when someone
  starts waiting whom this account wasn't told about at the group's last
  check on this device (more members without an address count; fewer
  don't; a group's first check shows the entry alone), or a waiting
  member's "Notify the admins" note reaches this Hub: that note then pops
  the group entry up instead of adding one of its own, also while Hub is
  locked or a hold runs if the entry already names them (an admin Hub that
  doesn't find them waiting still shows the member's own entry). The
  members' Hubs send nothing for this, so members on 3.0.x or GO are named
  too. It follows the group's "Join and group key requests" setting, and
  nothing is checked while a key notice holds the prompt back.
- **A note in general for each key update** (`groupKeyUpdateNotice.ts`,
  `useGroupKeyUpdateNoticeSender.ts`, `GroupKeyUpdateNotice.tsx`): after an
  admin's Hub publishes a group key or admin key, it keeps a note (per account
  on this PC, for a day) and the group's chat posts it in general as a
  message, sealed, once this Hub seals with the new group key (an admin key's
  note goes with the group key held; a send that would wait isn't tried, a
  failed post is tried again a minute later, and in a group whose chat
  doesn't encrypt here the note is dropped, never sent plain). It says
  who updated which key and its number, why (the first key, members joined
  or left, admins added or removed, the newest key was a former admin's, or
  a new key with the same people), who the new key added and who it left out
  compared with the key it replaced (by name or address, with pictures), and
  why each one is out: left the group, removed by an admin (a kick for the
  group since the key it replaced), banned (the group's ban list), or no
  longer an admin (still a member). With a key file that listed no one, the
  members who joined after it count as added. Everyone in the group sees
  both keys' notes. Updated Hubs draw it as the group's, in orange, in the
  reader's language, only when its sender is an admin of the group and named
  itself as the updater, with every name read from Core for its address on
  the reader's Hub (a note's own names are ignored), twelve people per list
  and then how many more; elsewhere, and on 3.0.x and GO, its English text
  shows as the sender's message (not translated, as the automatic welcome).
  A ban that ran out doesn't count as one.
  A note found among the loaded messages isn't posted again.
- **Find groups** calls a private group "end-to-end encrypted" only when the
  signed-in account is in it and this PC knows it encrypts, and (like the
  chat header) only with the send switch on; every other private group is
  just "Private group".
- **A member made an admin** gets the admins-only events sent before: they
  are in no group digest and are served only to admins, so once Core lists
  the account as an admin (also when Hub starts as one), its Hub sends its
  admin digest to admins' Hubs (again 35 s and 2 minutes later, once their
  cached answer from Core has expired), they answer with theirs, and it
  fetches the admin streams it lacks, also events written before the
  promotion with no later event of their author ("Admins only" below: its
  own streams and sync, promotion and demotion). It doesn't wait for the
  admin key list: the events it fetches wait sealed and open once the list
  is handed over; the hand-over sends its admin digest again. An admin's
  Hub answers a digest that stands elsewhere at once, also when it sent the
  new admin's Hub one before that Hub knew its account was an admin (it keeps
  an admin digest meanwhile, for up to 6 minutes, but acts on it only while
  it is under 2 minutes old, as for any digest; an older one is dropped, and
  the promotion's own digest announcements bring the catch-up). Scenarios: `e2e-admin-sync`, and `e2e-admin-catch-up` (as on
  real Hubs: kept answers from Core on both sides, the admins' Hub's digest
  dropped before the new admin's window knew, no confirmed flag from the
  window, a Hub of the account that doesn't answer; the admin key list
  later; an admin's Hub that missed the event holds the same tree, the
  author's Hub sends it).
- **What's New** (`QChatWhatsNewDialog.tsx`): with a send switch on, the
  window's first card, across both columns with the encrypted header's lock,
  says DMs and private groups can now be end-to-end encrypted, when each
  switches over, and that photos and files aren't encrypted yet; with only
  one switch on, it speaks of that one only (`qchatE2eDmSend`: DMs,
  `qchatE2eGroupSend`: private groups). A DM switches over once the other
  person's Hub can read encrypted messages only with `'when_ready'`; with
  `'always'` the card says DMs are now sent encrypted. With both off it
  isn't shown.

## Admins only

What admins do for admins only (an admins-only message, anything aimed at
one, and everything in a channel only admins read, its settings and category
included) reaches admins' Hubs and nothing else. A member's Hub, a former
admin's Hub and a Hub that only relays the group's traffic get no event, no
notice, no gap in a sequence, no channel, category or head, no settings
version, no typing and no file lookup that says admins are doing anything.
How the Hubs sync it is in `docs/reticulum-chat-sync-architecture.md`,
"Admins' Own Sync". In short:

- **Their own streams and sync.** Each admin writes admins-only events on an
  author stream of their own for the group (the window reserves the sequence
  with the event's scope), so the stream members' Hubs see has no gap for
  them. After such a publish, a notice goes straight to admins' Hubs (never
  passed on) and no group digest follows, from the author's Hub or from the
  admins' Hubs that fetch the event; admins' Hubs compare their admin
  streams with each other (`admin_digest_v1`). Nothing in the key format,
  the envelope, the signed fields or the payload hash changes: the notice
  carries the same signed fields as `event_notice_v3`.
- **Settings.** Admins-only channel settings reach admins only, and the
  public settings snapshot's latest event and version count members'
  settings only, so they don't move when admins change something of their
  own. Members' Hubs refuse admins-only settings an older Hub serves them.
- **A members channel made admins-only.** In a group that encrypts, the
  window sends three settings events, each after the one before (settings
  apply in time order): an archive sealed with the group key (on the stream
  members' Hubs see), then a restore and the admins-only settings, both
  sealed with the admin key (on the admin stream). Members' Hubs get only the
  archive: to them it is an archived channel. Admins' Hubs see it open and
  admins only, and serve members its members' events as members' Hubs do,
  so it looks archived from there too. Nothing goes out unless the admin key can seal at that
  moment; if the archive fails nothing changed; if a later event fails it is
  tried again (three times), and Save again goes on from where it stopped.
  The channel keeps its place in the list admins see, and members' channels
  keep their numbers, as after an archive. Opened to members again: the
  settings with the members' read mode, then a restore, both sealed with the
  group key. In a group that doesn't encrypt, one plain settings change goes
  out, as on develop (nothing can be hidden there).
- **Categories and positions.** A category only admins see (an admin key
  file exists, and every channel in it is admins only or it holds none yet;
  never the default category) is sealed with the admin key. Before a members
  channel goes into it, it is sealed again with the group key. In a group
  that encrypts, what members read is numbered among itself, and admins-only
  channels and categories by their place in the list admins see, so members'
  positions skip no number.
- **Typing.** None is sent while an Admins-only message, a reply to one or an
  edit of one is written, in a channel only admins read, under an
  admins-only thread root, or while the channel's read mode or the root's
  scope isn't known yet. Main refuses such typing too, and a Hub whose
  account isn't an admin never shows typing for such a channel.
- **What is served, and to whom.** Admins-only events go only to an admin
  whose Hub opens envelopes (it said `e2` in its hello, or it took part in
  admins' own sync, either over a link: a single packet could name any
  Hub); a Hub not heard from is asked for its hello first.
  Anyone else is answered as for something this Hub doesn't hold
  (`unknown_event`, `no_history_events`, `manifest_not_found`), never "admins
  only", and history pages are refilled past what is held back. Find groups
  activity, a relay's cache and the window's sync state for an account that
  isn't an admin leave them out.
- **Files.** A file of a message only admins read is looked up only at the
  Hub that served the message and at admins' Hubs, with hop limit 0, so no
  Hub passes the lookup on. A Hub says it holds a file, or serves it, only to
  someone who may read a message there that holds it. The bytes are still
  plain until attachments are encrypted.
- **Admin key notices** for the admin key go straight to admins' Hubs (those
  bound to an admin's account).
- **"Turn on encryption"** also makes the admin key, in the same click (both
  fees shown), when a search found no admin key file, so its first publish
  doesn't show when admins first used Admins only. It never publishes over a
  file that may exist.
- **A send refused** because its channel turned admins-only says only that
  the channel is no longer available, as an archived one would.
- **Promotion and demotion.** A member made an admin catches up on admins-only
  events written before, through admins' own sync, without waiting for a new
  one. A demoted admin's Hub stops taking part; it forgets the admin key list
  and what it opened with it (opened text, search text, mentions; the files
  are let go), and the open chat drops the admins-only rows. The window
  sees the demotion when it reads the list of groups the account
  administers again (every few minutes); it then reads the open group's
  admin list again, takes the account out of it at once, and drops the rows
  once main has the new list. The same
  happens when an admin is removed from the group (kicked, banned, or
  leaving), as soon as the window's group list no longer holds the group:
  main asks Core whether the account is still a member (a sign-out or
  another account signing in forgets nothing), and the open chat drops the
  rows whatever the admin list read before still says. Read marks go only
  to groups main holds the account in, so none is sent for a group joined a
  moment ago or one the account was removed from. The sealed
  events stay, unopened, for another admin account on the PC, and open again
  if the account is made an admin again. A mention remembered from an
  admins-only message never counts for an account that isn't an admin.
- **Older Hubs.** Hubs on 3.0.x or GO get no admins-only events, even an
  admin's: they can't open them (they showed as empty messages) and would
  serve them to anyone. An older admin's Hub, which never says whether it
  opens envelopes, may be sent the admins' notice, the admin key notice and
  a file lookup with hop limit 0, as an admin's Hub not heard from yet is: it
  drops the first two (kinds it doesn't know), stops the lookup and passes
  nothing on. Admins on older Hubs keep the admin key file for Q-Apps, and
  can still make admin channels the old way (plain settings, as on develop).

### What stays visible, and why

- **Who the admins are**: Core lists them, on chain.
- **The admin key file on QDN**: that it exists, who published each version
  and when, and about how many admins it is sealed for. Hiding it would need
  another way to find key files, and older Hubs and Q-Apps that use admin
  encryption would no longer find the key.
- **Q-App data sealed with the admin key** and published on QDN: the app
  decides what it publishes.
- **Traffic between admins' Hubs**, as a Reticulum transport node on the path
  sees it: encrypted, but its sizes, times and the Hubs it goes between (and
  Hubs are tied to accounts by their published leases). Hiding it would need
  padding or cover traffic.
- **That admins are online**: presence, as for everyone.
- **What a former admin already read**: it can't be taken back; a new admin
  key cuts off what comes after.
- **Someone with access to an admin's disk**: the sealed envelopes, the
  opened-text cache and, until attachments are encrypted, the plain files,
  in a store every account on that PC shares.
- **An older Hub running at the same time as an updated one on an admin's
  PC**: it reads the shared database, so it can pass on the sealed
  admins-only events stored there (it can't open them). Rare: it needs two
  Hub versions running at once on an admin's PC.
- **Admin channels made the old way**, by an admin on 3.0.x or GO, or in a
  group that doesn't encrypt: their plain settings name them to every
  member's Hub, as on develop. Hiding them needs encryption.
- **A members channel made admins-only**: members see it archived (the
  archive is theirs: they could read the channel until then).
- **"Notify the admins"** still goes along the group's routes: it shows that
  a member waits for a key, not what admins do.
- **Calls**: an admins' call is the group's one call.
- **An admins-only channel later opened to members** appears to them from
  then on: an admin's own choice.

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

An admins-only event's readable fields travel only between admins' Hubs
("Admins only"): members' Hubs and relays never get the event.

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
