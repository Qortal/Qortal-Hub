# Q-Chat scenarios

A scenario is a Node script that runs real Q-Chat code against the real SQLite
schema with two or more synthetic identities, and exits non-zero when an
assertion fails. It replaces a "walk through this by hand with a second account"
checklist item.

No Electron, no display server, no wallet, no Qortal Core, no Reticulum daemon.

```bash
node electron/scenarios/runner.mjs --list
node electron/scenarios/runner.mjs group-message-roundtrip
```

The runner exits `0` when every assertion passes, `1` on assertion failure, and
`2` if the runner itself broke. `npm test` does not run these — they need
`electron/build/` to be compiled first, as CI does (plain `tsc`: the scenarios
run under Node, so `npm run build`'s Electron rebuild of `better-sqlite3` is
not wanted here):

```bash
cd electron && npx tsc -p tsconfig.json
```

## Shape

`scenarios/<name>.mjs` default-exports:

```js
export default {
  name: 'group-message-roundtrip',
  delivery: 'resource', // or 'direct' where transport is intentionally skipped
  timeoutMs: 30_000, // optional, default 30s
  needsLegacyBuild: true, // optional, see "Older Hubs"
  async run(ctx) {
    await ctx.check('does the thing', () => {
      if (!something) throw new Error('what was observed instead');
    });
  },
};
```

`ctx.check` awaits its callback, so an async assertion that rejects is a
failure rather than a truthy Promise. Each call prints one line.

`delivery` is required in spirit:

- `'direct'` — the event is handed to the reader's accept path, skipping the
  transport (`ctx.deliverEventDirect`). Correct for anything asserting on what
  the reader does with an already-received event: notification precedence, read
  state, dismissal.
- `'resource'` — the event travels through the fake bridge. Use only once the
  resource-transfer fake exists; see design D7.

A scenario claiming delivery coverage must not use `'direct'`.

## Context

| Member                                                 | Purpose                                                                          |
| ------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `ctx.makeIdentity({label})`                            | Ed25519 keypair + derived Qortal address + hex presence hash + `signLocalFields` |
| `ctx.signEvent(identity, ctx.chat, overrides)`         | A correctly signed, hash-consistent `ReticulumChatEvent`                         |
| `ctx.createRouter()`                                   | In-process bridge router: `register`, `bridgeFor`, `deliverTo`, `resources`      |
| `ctx.checkBridgeContract(bridge)`                      | Fails if the fake lacks a method the manager calls                               |
| `ctx.makeManager({identity, bridge, dbPath, canSign})` | A real `ReticulumChatManager`                                                    |
| `ctx.joinGroup(manager, groupId)`                      | Membership + subscribe                                                           |
| `ctx.exchangeSubscriptions(a, b)`                      | Teach two managers about each other's subscriptions                              |
| `ctx.waitForEvent(manager, predicate, ms)`             | Resolve on the next matching `event`, or `null`                                  |
| `ctx.historyIds(manager, groupId, channel?)`           | Event ids in local history                                                       |
| `ctx.deliverEventDirect(manager, event, sender)`       | Accept + emit, skipping transport                                                |
| `ctx.settle(ms)`                                       | Let queued work land                                                             |
| `ctx.workDir`                                          | Temp directory, removed at teardown                                              |
| `ctx.onCleanup(fn)`                                    | Teardown, run in reverse order even on failure                                   |
| `ctx.legacyBuild`                                      | The older build `QCHAT_LEGACY_BUILD` names, see "Older Hubs"                     |

`ctx.chat` is the compiled `reticulum-chat` module, for helpers like
`hashReticulumChatPayload` and `buildReticulumChatSignedFields`.

## Older Hubs

A scenario can run an older Hub's manager beside this checkout's, to check that
a change still works with Hubs that haven't updated. Compile the older Hub's
`electron/src` into a folder of its own, and name that folder in
`QCHAT_LEGACY_BUILD`. For Hub 3.0.3 (`f3b75daa`), from the repo root:

```bash
repo=$PWD out=~/.cache/qchat-legacy-303 src=$(mktemp -d)
rm -rf "$out"
git archive f3b75daa electron/src electron/tsconfig.json | tar -x -C "$src"
ln -s "$repo/electron/node_modules" "$src/electron/node_modules"
(cd "$src/electron" && "$repo/electron/node_modules/.bin/tsc" -p tsconfig.json --outDir "$out" --noCheck)
ln -sfn "$repo/electron/node_modules" "$out/node_modules"
rm -rf "$src"
QCHAT_LEGACY_BUILD="$out" npm run test:scenarios
```

Each run starts from an empty folder, so it can be run again after a pull. The
older code runs on this checkout's packages (the `node_modules` link), and
`--noCheck` skips type checking against them.

A scenario that sets `needsLegacyBuild: true` gets that build as
`ctx.legacyBuild` and passes it to `ctx.makeManager({ ..., build })`, and to
`ctx.makeIdentity({ ..., build })` so that the older Hub's identity signs in
that build's canonical form; see `scenarios/legacy-hub-group-message.mjs`. Without `QCHAT_LEGACY_BUILD` the
runner skips it and prints `SKIP` with the reason; a folder that holds no
compiled Hub fails it.

## Paths through relays, and account leases

By default every Hub is every other Hub's overlay neighbour. For a path
through relays, link identities with `router.link(a, b)` **before** their Hubs
are made (a Hub subscribing before any link exists reaches every Hub); from
then on a fanout reaches only linked neighbours, while a send to one
destination still reaches any Hub, as Reticulum routes it.
`router.register(identity, { dropsKinds: ['gkey'] })` makes a Hub that drops
those kinds before its manager sees them, as Hubs on 3.0.x do with kinds added
later. `router.received` logs every wire handed to a Hub (`to`, `from`,
`kind`, `dropped`).

`ctx.makeManager({ ..., leases })` gives a manager the account endpoint leases
presence would give it: identities or `{ address, presence }`, or a function
returning them, so sends by address (DMs, key notices) find those Hubs. See
`scenarios/group-key-notice.mjs`. A key notice picks members' Hubs among them
with `validateGroupMembers` (Core asked about many accounts at once, as Hub's
setup gives it), which `makeManager` passes through when given; it goes
straight to them after `sendGroupKeyNotice` answers, so wait for it.

## Resources a reader asks for

A history page, a linked event (how a Hub fetches an event after its notice,
for every event after an author's first), an author's manifest or range, a DM
page and a Q-Land chat page are started by the reader: it opens the link with
the signed request in `authMessage`, and the fake bridge hands that request
to the provider's manager (`authorizeResource`, as the real bridge does)
before it copies the bytes, matched by the reader's transfer id only
(`REQUESTER_INITIATED_AUTH_TYPES` in `router.mjs`). So a second event from one
author arrives, and an admins-only event (left out of group digests) reaches
the Hubs its provider serves it to and no others. See
`scenarios/e2e-group-send.mjs`.

## Things the first spike proved, so you do not rediscover them

- **`signLocalFields` must return `authorAddress` and `authorPublicKey`.** The
  short shape (`publicKey` + `signature`) makes `isValidatedGroupMember` throw on
  `undefined.trim()` in the metadata-snapshot request path, which crashes the
  process instead of logging a rejection.
- **Presence hashes must be hex, 16–64 chars.** `localPeerHash()` returns
  `undefined` otherwise, every route lookup finds no next hop, and the failure is
  silent. Use `hexPresence()`.
- **`payloadHash` must be `hashReticulumChatPayload(encryptedPayload)`.** A
  placeholder is rejected as `Invalid event`.
- **`eventId` must be at least 8 characters.**
- **Subscriptions must be exchanged** before a publish can route. Without
  `exchangeSubscriptions`, `publishEvent` reports `ok: true` and delivers nothing.
- **Publishing sends only a notice.** The event body is a separate resource
  transfer. That is why `delivery` exists and why `deliverEventDirect` accepts the
  event directly instead of faking a wire.

## Notes for scenario authors

- Prefer one scenario per manual checklist item, and name it after the item, so a
  reviewer can diff the old checkbox against the new file.
- Assert the negative too. "Exactly one notification" catches duplication;
  "at least one" does not.
- Do not add `setTimeout`-based sleeps beyond `ctx.settle`; if a scenario needs a
  longer wait, the thing being waited for should emit an event.
- The fake bridge is not the real bridge. When the manager grows a call the fake
  lacks, `checkBridgeContract` fails — update `router.mjs`, do not delete the
  check.
