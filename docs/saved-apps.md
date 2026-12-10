# Saved apps: pins, folders and bookmarks on QDN

The launcher's pinned apps, folders and bookmarks follow the account to every
device through its settings on QDN: the encrypted `DOCUMENT_PRIVATE /
<name> / ext_saved_settings`. One publish holds everything, so one save costs
one fee.

## The settings document

```json
{
  "sortablePinnedApps": [{ "name": "Q-Mail", "service": "APP" }],
  "appBookmarks": { "version": 1, "folders": [], "bookmarks": [] },
  "launcherOrder": ["APP-Q-Mail"],
  "savedApps": {
    "v": 1,
    "pins": [
      {
        "k": "APP|q-mail|",
        "app": { "name": "Q-Mail", "service": "APP" },
        "pos": "V",
        "at": 1795120000000
      },
      { "k": "WEBSITE|publisher|", "removed": true, "at": 1795120500000 }
    ],
    "folders": [
      { "id": "f3Kq9TzA1b", "name": "Games", "pos": "X", "at": 1795120000000 }
    ],
    "bookmarks": [
      {
        "k": "APP|q-blog||blog/post-1",
        "id": "b8Nx4MvC2d",
        "name": "Post 1",
        "service": "APP",
        "appName": "Q-Blog",
        "path": "blog/post-1",
        "folder": "f3Kq9TzA1b",
        "pos": "V",
        "at": 1795120000000
      }
    ]
  },
  "privateAppLogos": {
    "DOCUMENT|publisher|app-id": {
      "logo": "data:image/webp;base64,UklGR…",
      "hash": "9f2c…"
    }
  },
  "homeLayout": {},
  "sidePanel": {}
}
```

- `savedApps` is the account's record of its saved apps. Every pin, folder and
  bookmark carries the time it last changed (`at`, in ms since 1970) and where
  it stands (`pos`). A removed one stays as `{ k | id, removed: true, at }`.
- `sortablePinnedApps`, `appBookmarks` and `launcherOrder` are filled from
  `savedApps` on every save, for Hubs and GO versions that don't know it:
  every pinned app, flat and in launcher order, and #374's folders, bookmarks
  and row order.
- `pins[].app` is the entry exactly as `sortablePinnedApps` holds it. A
  bookmark's `name` is its own name and `appName` the app's; `identifier` is
  there only when it isn't the default. `folder` is a folder's id, or `null`
  for the row.
- A `savedApps` with a `v` this Hub doesn't know counts as missing. A record
  without the right shape is skipped, and skipping never counts as a removal.

## Keys

- A pin is `SERVICE|name|identifier`, a bookmark `SERVICE|name|identifier|path`,
  a private app's bookmark `private|SERVICE|name|identifier`, a folder its
  `id`.
- The service is in upper case, the name trimmed and in lower case. A missing
  identifier, `''`, `'null'` and `'default'` are all `''`, the default
  resource. A path loses its leading and trailing `/`, its query and its
  fragment. In each part `%` is `%25` and `|` is `%7C`.
- So a page bookmarked on two devices is one bookmark. Editing a bookmark's
  link removes the old page and adds the new one; its `id` goes along.
- A private app pinned on this device is told apart by the same rule.
  Opening it pinned, publishing it or updating it refreshes its pin, also one
  whose name was written another way, and the pin keeps its own spelling, so
  its key and its place stay; any other pin of the app goes. The tab's pin
  button, the launcher, the apps bar and the launcher's search take its pins
  for one app. A pin that can't be shown (no name, service or identifier)
  counts only when written exactly as the app, as before, and the refresh goes
  to a pin that can.

## Private apps in folders

- A private app put into a folder gets a bookmark of itself, as a public app
  gets one of its start page, and stays pinned. Its record keeps the encrypted
  resource and the group that decrypts it inside `privateApp`, with no
  `service` or `appName` of its own:

```json
{
  "k": "private|DOCUMENT|publisher|tool-1",
  "id": "p4Lm2QxR8s",
  "name": "Notes",
  "privateApp": {
    "service": "DOCUMENT",
    "name": "Publisher",
    "identifier": "tool-1",
    "groupId": 12
  },
  "folder": "f3Kq9TzA1b",
  "pos": "W",
  "at": 1795120000000
}
```

- Its key is `private|` and the app's pin key, which no page bookmark's key
  can be: a page of the same resource, as Hubs before this one bookmarked a
  private app's tab, stays a bookmark of its own. Its identifier is kept as
  the pin has it, `default` and `null` too.
- A Hub that knows `savedApps` but not these records finds no page in one and
  skips it, which never counts as a removal. If that Hub saves, the record is
  gone from QDN's copy and stays on this device, which offers it again (see
  Merging), unless that Hub unpinned the app: it showed the app in the row,
  where unpinning was all there was to do, so the bookmark goes with the pin.
  A record without its group (0 is none) is skipped too, never read as a
  page.
- `appBookmarks`, `launcherOrder` and the order of `sortablePinnedApps` are
  made as those older Hubs and GO make them, without these bookmarks: they
  would open one as a page, and they show the app in the row, where the pin
  list has it. A copy one of them saved says nothing about these bookmarks:
  each stays, unless that copy no longer pins its app. If that copy no longer
  has its folder, it goes to the row, as removing a folder here leaves it:
  that client never showed it in the folder.
- A device's first sign-in takes them in as QDN's copy has them, though #374's
  rules fill the bookmarks from `appBookmarks`.
- In the bookmarks store such a bookmark has the resource as `service`,
  `appName` and `identifier`, an empty `path`, and `privateApp: { groupId }`.
  The launcher, the apps bar and the bookmarks menu open it decrypted: as the
  app's pin when the pin names its group, else from what the bookmark keeps
  when it names its resource and group. When neither does (a bookmark kept
  on this device from before, say), it shows locked in the launcher and the
  bookmarks menu and opens nothing, never a page; the apps bar and the
  launcher's search leave it out. The top bar suggests the pinned app, not
  its bookmark.

## Order

- `pos` strings sort as plain text, then by key ("fractional indexing"), so
  two items that got the same position on two devices are in key order on
  every device. A new or moved item gets one between its new neighbours, so
  moves of two different items on two devices are both kept.
- The row holds the pins, folders and bookmarks outside folders in one order;
  each folder orders its own bookmarks. A pinned app whose start page is
  bookmarked in a folder shows in that folder. A bookmark whose folder was
  removed (on another device, say) shows in the row, where its position puts
  it.

## Merging

- For each item, the record with the later `at` wins. A removal is a record
  too. At the same `at`, a removal wins, then the record whose JSON sorts
  higher. A record only one side has is kept. So devices that have seen the
  same changes show the same launcher, in whatever order they saw them.
- One time per record: a rename and a move of one bookmark made on two devices
  before either saved keep only the later.
- Removals are kept 180 days, at most 1,000. An item gone from a newer copy
  with no record goes too only if its removal can have expired: the device
  last saw QDN's copy list it (taking it in, saving it, or finding it the same
  at a sign-in) more than 180 days ago, and the item hadn't changed for 180
  days, nor here since.
- Anything else missing was saved over by a device that didn't know it (one
  whose first copy was saved by Hub 3.0.3, say). It stays here until a copy
  holds a record of it: Revert keeps it and it never counts as expired. It
  isn't on QDN, so the Save button offers it. A folder removed elsewhere
  while this device was away for more than 180 days, after Hub 3.0.3 saved
  the pin list alone, can come back that way: losing one nobody removed
  would be worse.

## Clocks

- `at` is this device's clock, but never earlier than 1 ms after the newest
  `at` it has seen, so a change made after seeing another device's counts as
  later. Only changes made on two devices before either saw the other's are
  ordered by their clocks.
- A copy is taken in only when its `updated` is later than the one last read
  here: QDN keeps a resource's latest version by that time, and a node that is
  behind may answer with an older copy. Only a device's first take-in compares
  it with this device's clock, as #368 does, to choose between QDN's pin list
  and its own.

## Private apps' logos

- A private app's logo is inside the encrypted app, so a Hub that hasn't
  opened the app has nothing to show for its pin. The pin keeps a small copy
  of it (`privateAppProperties.logo`: WebP, or PNG, at most 96 px on its
  longer side) with the SHA-256 of the app's own logo (`logoHash`).
- Opening a pinned private app from anywhere gives its pin the logo the app
  has, when the pin has none, one with another hash, or one that is neither
  small enough to save (see below) nor the app's whole logo: only for the
  account that opened it, while it is signed in. Where the logo can't be made
  small, the pin keeps it whole with its hash, and it isn't drawn again at
  the next open.
- `privateAppLogos` carries those copies, keyed as pins are (see Keys): `logo`
  is a data URL of at most 16,384 characters, `hash` 64 hex characters, at
  most 100 of them. A save writes one for each private app it pins: this
  device's, else the one QDN's copy carries as last read or saved here. A
  logo kept from before logos were made small is made small then.
- At sign-in and before a save, each private app pinned without a logo here
  gets the one QDN's copy carries; after a pin list is taken in (QDN's pin
  list has no logos), the pins get back the logos they showed. Revert does
  the same for the private apps it pins again. A logo here stays: opening the
  app is what changes it.
- Logos aren't records: they have no time, a logo alone is never a change
  to save, and a pin's logo never makes it differ from QDN's. Giving a pin a
  logo leaves the time its pin list last changed here as it was. Logos go to
  QDN with the next save. Clients that don't know the field save without
  it; the logos stay on the devices that have them and go back with their
  next save.
- Code: `src/components/Apps/AppsLauncher/privateAppLogos.ts`, and the
  take-in, save and Revert in `savedAppsSync.ts`.

## Hubs and GO that don't know `savedApps`

- Hub 3.0.3 writes `{ sortablePinnedApps }` only, with each private app as
  `{}`. GO v0.0.20 and Hubs with #374 also write `appBookmarks` and
  `launcherOrder`. Either way `savedApps` is gone after they save.
- The next Hub to read such a copy takes the differences between those fields
  and what it last saw on QDN as that client's changes: pins added, removed or
  moved, and (with `appBookmarks`) folders and bookmarks added, removed,
  renamed or moved. They are timed at the copy's `updated`, and at least 1 ms
  after the version of each item that client saw. What this device kept that
  QDN's copy had none of, that client never saw: it stays.
- No `appBookmarks` says nothing about folders and bookmarks: they stay as
  they are, no longer on QDN, so the Save button offers them. Each `{}` entry
  is a private app nobody can read: this device's stay pinned, and count as
  saved, one per entry; at a device's first sign-in, the one after the same
  app in its pin list, else the next one there. Neither counts as expired.
- The same applies to a copy whose older fields no longer match its
  `savedApps`.
- An older Hub still saves its whole pin list, so the last writer wins there.
  GO v0.0.20 and Hubs with #374 merge without removing, so a removed pin or
  bookmark can come back after one of them saves.

## On a device

- `ext_saved_apps:<address>`: this device's own record, with the time of each
  change made here. It is updated as the pin list, the bookmarks or the
  launcher's order change.
- `ext_saved_apps_qdn:<address>`: QDN's copy as last read or saved here, which
  Revert goes back to and changes are measured against; whether it holds
  folders and bookmarks; what it keeps that QDN's copy has no record of, and
  the private apps it holds as `{}`; and when this device last saw QDN's copy.
- `ext_private_app_logos_qdn:<address>`: the logos QDN's copy carries, as
  last read or saved here, with that copy's time. A copy older than that one
  doesn't replace them.
- Revert puts back that copy. When no copy read or saved here held folders and
  bookmarks (Hub 3.0.3 saves the pin list alone), it puts back the pins only:
  this device's folders and bookmarks stay as they are.
- At sign-in and before a save, QDN's copy is merged in and the launcher's
  stores (the pin list, the bookmarks and the row's order) are filled from the
  result. The first time on a device, #374's rules run once first.
- The merged result is kept only once the launcher's stores show it. If the
  account changes meanwhile or the bookmarks can't be read, QDN's copy is
  taken in again later: stores left as they were would otherwise be recorded
  as changes made here.
- Bookmarks that can't be read are never written over, and a save waits until
  they can be. A device without a bookmarks store (not the desktop app) keeps
  pins only and leaves folders and bookmarks as they are on QDN.
- The bookmarks menu reads the store again whenever it changes, so a change
  made from it never writes an older list back.

Code: `src/components/Apps/AppsLauncher/savedApps.ts` (format, merge, the
older fields), `savedAppsSync.ts` (the device's records, sign-in, save,
Revert), `savedAppsKeys.ts`, `savedAppsPositions.ts`, and
`src/components/Apps/AppBookmarks/privateAppBookmarks.ts`.
