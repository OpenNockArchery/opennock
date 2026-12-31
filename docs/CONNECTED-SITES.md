# Connecting separately hosted sites

Status: design, 2026-12-30. Nothing here is built except the parts listed under [Already in place](#already-in-place).

## What it's for

A club will be able to use a hosted service or run its own copy. Connecting two sites makes tournaments easier to run between them:

1. **Entries.** An archer enters another club's tournament with their existing profile, without making a second one.
2. **Archer lists.** An organizer picks archers from a connected club's list instead of typing them in.
3. **Results.** An archer opens a tournament they shot elsewhere from their own history.

It isn't for scoring one event live on two sites at once. The host's site keeps the scores, and visiting scorers use the host's site.

## Design decisions

- Sharing doesn't copy data.
- An archer has one home.
- An archer can join more than one club.
- Archers from another site don't appear in most of the app. The connection is mostly for tournaments and archer lists.

## Rules

- **Every record lives in one place.** A site shows another site's records by asking for them when someone opens them. It doesn't save them on the server or the device.
- **One home for each archer.** Their account, profile, bows, practice and coaching stay there. Other sites hold only a link to it.
- **A tournament belongs to its host.** The host keeps the entries and official scores, including the name, division and club each archer entered with. That is the tournament's own record, and a later profile change doesn't alter it.
- **Out of sight unless entered.** An archer from another site appears only in the tournaments they enter, and in the list an organizer opens to pick entries. Unless they join the club, they don't appear in its members or search. They never appear in its coaching or comparisons.
- **No central service.** Two sites talk directly. Hosted clubs use the same protocol as clubs running their own copy.
- **Two separate permissions.** Administrators of both sites agree to connect. That lists nobody. Each archer, or their guardian, then chooses to be listed or to enter.
- **Never match people by name or email.** An archer proves who they are by signing in at their home.
- **Each site works alone.** If the other site is down, its lists and results say they can't be reached. Everything else works, including scoring a tournament that already has its entries.
- **Never shared:** practice, coach notes, scans, contact details, birth dates, or a hidden second scorer's record.

## How it works

### Site identity

Each site already has a random 128-bit ID. Add an Ed25519 signing key, created on the site, with its private half kept as a secret. A site describes itself at `/.well-known/opennock`: site ID, name, public keys and supported protocol versions. It lists no people or events.

A site trusts another by its **key and address together**, agreed when the administrators connect. A changed address or an unknown key pauses the connection until an administrator checks it. A site changes keys by signing the new one with the old one.

### Connecting two sites

1. An administrator at Club A enters Club B's address.
2. A reads B's description and shows its name and address. The administrator confirms.
3. B's administrators see the request and accept or refuse it.
4. Both sites record who agreed, when, and what the connection allows.

Either side can end it at any time.

### Entering a tournament at another club

1. The archer opens the tournament on the host's site and chooses **Enter with my home club**.
2. The host sends them to their home site to sign in and choose the profile: their own, or a child they're guardian of.
3. Their home shows exactly what the host will receive: name, division, bow type and club. They confirm.
4. The host saves the entry with a link to the home profile. The home saves a link to the entry.

This is the OAuth authorization-code flow with PKCE, which the hosted sign-in already uses. The request works once and expires in 10 minutes.

### Picking from another club's list

An organizer opens a connected club's list while adding entries. It is read live and shows name, division and club, only for archers who chose to be listed. Picking someone sends a request to their home. They become an entry when they or their guardian accept.

### Opening results from elsewhere

The archer's history at home shows an entry for each tournament they shot elsewhere. Opening it asks the host for that archer's scores, in the [archer export](API.md) format, and shows them without saving.

- Requests are signed by the asking site and name the site they're for. A timestamp and nonce stop replays.
- The host checks the connection and what that archer may see now, every time. A correction shows the next time the result is opened.
- Totals and averages at home leave out scores from elsewhere, because they may not be reachable.

An archer who wants to keep a result can download it. That is their own file, not something either site keeps up to date.

### Ending it

| Who | What happens |
| --- | --- |
| The archer stops being listed | They disappear from the other club's list straight away. |
| The archer removes a tournament link | It leaves their history. The host's official result stays. |
| Either club disconnects | Lists and results from the other site can't be opened. Tournaments already held keep their entries and scores. |

There are no copies to find or delete.

### Joining a second club

An archer can join several clubs, such as a local club and a college club. The second club lists them as a member with a link to their home, and sees only their name, division and tournaments there. Entering a tournament never needs membership.

The app already allows several memberships when the clubs share one site. It has no home club setting yet.

### Moving home

An archer moves by signing in at both sites. The new home confirms it has everything before the old one lets go, so there is never more than one home. Tournaments and club records stay with the club that ran them.

## What we give up

- A tournament result can't be opened from home while the host's site is down.
- If a host closes its site for good, results there are gone unless the archer or the club downloaded them. The app should say this when an archer enters.

## Risks to handle

| Risk | Handling |
| --- | --- |
| An administrator enters an address that makes our server call something private | HTTPS only, public hostnames only, no redirects, short timeout, small reply limit |
| Another site sends false results | They're always labeled with their source and never enter this club's results |
| A stolen token | It works only with the connected site's signature, for one archer |
| A site floods another | Limits per connection. Scoring always comes first. |
| A browser or server quietly keeps a copy | Replies are marked not to be stored, and tests check the offline storage |
| Sites on different versions | Both list the versions they support. Each release keeps the previous one working. |
| Children's records | Only a guardian can list or enter a child. Removing a guardian ends what they set up. |

## Order of work

1. **Identity.** Signing key and `/.well-known/opennock`.
2. **Connect two clubs and enter a tournament.** Test with two separate local sites: outage, correction, withdrawal, removed permission and an imported club.
3. **Archer lists and results from elsewhere.**
4. **Moving home.**

## Already in place

- Random site IDs, record IDs and version history.
- Imports that record the site they came from.
- OAuth sign-in between origins, and guest and visiting entries on one site.

## Before anyone can run their own copy

- **Source link.** The license is AGPL-3.0. The app needs a link to its source code, which the license requires for changed copies run as a service.
- **Install and upgrade guide** for a Cloudflare account, including secrets, email and database updates.
- **Security updates:** how people running their own copy hear about them.
