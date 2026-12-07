# Group avatars

A group's avatar is a QDN resource: service `THUMBNAIL`, identifier
`qortal_group_avatar_<groupId>`. Any registered name can publish that
identifier, so a client must decide whose copy to show. Hub's rule:

| The group's owner                                        | The avatar shown                                                 |
| -------------------------------------------------------- | ---------------------------------------------------------------- |
| has a name                                               | the copy under the owner's primary name (unchanged)              |
| is the null account `QdSnUy6sUiEnaN87dWmE92g1uQjrvPgrWG` | the newest copy published under a name that a current admin owns |
| is any other address without a name                      | none                                                             |

The null account has no name and signs nothing, so a group handed to it (MINTER,
GENCHAT, General Chat and others) could never get an avatar before. Such groups
are run by their admins, so their admins set it.

## Reading

`src/components/Group/groupAvatarName.ts` holds the rule;
`src/components/Group/useGroupAvatarNames.ts` gives each view the name to put in
`/arbitrary/THUMBNAIL/<name>/qortal_group_avatar_<groupId>`.

For a group owned by the null account:

1. One search lists every group's copies:
   `/arbitrary/resources/search?service=THUMBNAIL&identifier=qortal_group_avatar_&prefix=true&mode=ALL&limit=0&excludeblocked=true`.
   Core's `identifier` matches longer identifiers too, so only the exact
   `qortal_group_avatar_<groupId>` counts. The search is reused for 10 minutes
   on the node it came from; another node is searched anew.
2. A group's copies are sorted newest first by Core's `updated` time (else
   `created`).
3. Its admins come from `/groups/members/<groupId>?onlyAdmins=true&limit=0`.
   A copy counts when its name is an admin's primary name, or when
   `/names/<name>` says an admin owns it (an admin may publish under another of
   their names). The first copy that counts is shown. Every copy is checked
   against the primary names; `/names/<name>` is asked for the 20 newest other
   copies only, so many copies from other names cost a bounded number of
   requests. The null account itself never counts.
4. When an admin stops being one, their copy stops counting and the one before
   it shows again. Blocked names are left out by the search.

A failed read is never taken for "no avatar": the view asks again after 30
seconds (up to three times in a row per node; an answer starts the count
again), and the next view of the group asks again. An answer is reused for 10
minutes, per node; a view that stays on screen asks again when it is that old.
An answer from a node Hub has since left never replaces a newer one.

A name that comes with a group owned by the null account is a former owner's
(the null account has none), so it is never used. In Q-Chat's group list, the
picture picked when this Hub created a group stops showing once the group is
the null account's: its admins' picture shows, as in every other view.

## Setting it

An admin of a group owned by the null account gets **Change group avatar** in
the group's menu (Q-Chat's group header). Hub reads the group and its admins
before the fee question and again after it is accepted; if the group has an
owner now, the account is no longer an admin, or Core doesn't answer within 15
seconds, nothing is published. Another question taking the fee question's
place counts as declining it. The avatar is published under the admin's own
name and shows on this Hub at once. A publish that fails after the dialog went
(another group was opened) is told in Hub's notice. An owner with a name sets
the avatar through **Update group**, as before.

There is no vote: any current admin can change the avatar, and the newest one
wins. A group that disagrees with an admin can remove them (for a group owned
by the null account, through the group's approval), and their avatar then
stops counting.

## Other clients

Hubs before this rule, and GO, show no avatar for groups owned by the null
account (as before). For groups whose owner has a name every client agrees.
A client that shows the newest copy from any name lets anyone change any
group's avatar; follow the rule above instead.
