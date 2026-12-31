# Clubs, membership and event permissions

## Status

Club details, dated club membership and separate account authority for `metadata`, `roster` and `manage-access` are built, with a mobile Clubs screen and encrypted drafts. Event hosts, registration states, visiting archers, captured representation and organizer actions are also built. Club field administration and wider delegation are not finished.

They have not been verified on physical phones or with large real tournaments.

Connected-site identity claims and sharing are not covered here. See [connecting separate sites](CONNECTED-SITES.md).

## How it works now

`src/domain/clubs.ts` now defines versioned Club, club membership timelines and separately revocable account authority; `types.ts` exposes the types without publishing their private records in bootstrap. `src/domain/event-management.ts` adds versioned host and registration capture with separate organizer authority; dedicated APIs expose permitted summaries and history. A `Person` can hold generic fields, but text affiliations do not establish membership or permission. A `FieldDefinition` with a club scope follows the rule below. Delegating field definitions to club staff is not implemented; only workspace administrators define fields.

Most administration routes need the workspace-wide `admin` role. Someone with only club permissions uses the club routes, which check those permissions on the server.

Hosted workspace member removal and role changes now append attributed club-authority revocations alongside clearing scoring grants and person/cohort relationship access. Restoration does not regrant those scopes. Event organizer authority now participates in the same attributed revocation transaction and remains inactive after restoration.

### Clubs

Club APIs have separate authorization from broad workspace administration. Scoped roster managers see minimal person identities for their club and may explicitly create an unclaimed person plus dated membership atomically. This never creates an account, coaching relationship, guardian link, scoring assignment or profile claim. Only workspace administrators can initially grant or expand club authority; scoped access managers can narrow or revoke existing grants within their own authority.

Every head retains consecutive immutable history, capped at 200 revisions and 512 KiB. Membership timelines contain at most 100 nonoverlapping periods, with inclusive joining and exclusive leaving dates. Corrections can remove erroneous periods from the current timeline while preserving prior revisions. Club lists cap at 200; relationship/detail/history pages cap at 25, with indexed club/person/account lookups. These are application bounds, not measured provider capacity.

Migration 0010 adds lookup/uniqueness indexes and private `club_authority_activations`. A grant is usable only when its current head version has an exact local activation, issuing site/generation match, unexpired permission, active club and current account. Portable archives retain authority history but never activation rows. Even source records whose scope happens to match the destination cannot grant access on restore. An explicit authorized command must issue the destination grant. Removal, role change or a new head invalidates the old activation by version.

Mutation admission and the atomic commit recheck the real session, current roles, site/generation/revision, delegated authority and target account. Local invited password accounts require active membership; hosted target accounts additionally require verified email. No local test falsifies email verification. Exact retries use the original journal record and receipt watermark, with current access rechecked; unrelated changes cannot convert a retry into a new revision. Restores validate each historical actor/club/person reference when it originally appeared, plus immutable history prefixes and unique logical relationships.

## Changing or removing a member in local mode

An administrator can change what another member can do, remove them, and restore them later. Only the workspace owner can make an existing member an administrator, or change or remove one. Nobody can change the owner or themselves. Inviting follows a different rule: any administrator can invite someone as an administrator. Club authority, including `manage-access`, doesn't allow any of this.

A role change leaves club and event authority alone, because it is given separately. Removing a member makes that authority unusable without revoking it, so restoring the member brings it back unless it has expired or was revoked meanwhile. This differs from hosted workspaces, described above. See the [API contract](API.md#members).

## Forgotten local passwords

Only the workspace owner can make a password link: the account that set up the workspace, while it is still an active administrator. The administrator role, a coach role and club authority (including `manage-access`) are not enough, because a password link gives full control of the account. The owner can reset other administrators but not their own account. If that account is missing or no longer an active administrator, nobody can make a link. When the site can send email, any member can reset their own password with an emailed code instead. See the [API contract](API.md#forgotten-passwords).

## Club-scoped participant fields

- **Definition.** Saving one requires an existing, active club on this site.
- **New value.** The archer must be a current member of that active club: joined on or before today and not yet left, compared as UTC dates. In addition, the editor must be permitted by the field and be one of:
  - a workspace administrator, who already holds every club action;
  - the archer's linked guardian, who acts for that archer and needs no club grant;
  - a coach who coaches that archer and holds a current `roster` grant for that same club. A site or team relationship, another club's grant, or `metadata` or `manage-access` alone is not enough.
- **Transaction.** Club state, the membership period and any club grant are checked again inside the write, including end dates and expiry that change no revision.
- **Reading.** Administrators see everything. A guardian keeps the existing view of their own archer's permitted values. A coach sees a club's profile and captured values only with that club's current `roster` grant. The reviewed division path remains part of the event result.
- **Classification.** A new capture uses a club value only for a current member; otherwise it is unknown, and a non-null entry override is rejected. A later review of the same entry and round keeps what an earlier review captured, so leaving a club does not change it.
- **Legacy.** A stored definition or value naming an unknown or inactive club stays readable to administrators, exportable and restorable. It is never rewritten and takes no new values. A new version of the definition may name a real club; earlier values stay with their original version.

## Events

The local implementation stores separate versioned `eventHosts`, `eventAuthorities` and `eventRegistrations`. Enabled organizer actions are `configure`, `register`, `manage-access`, `prepare`, `assign-tasks`, `correct`, `rule`, `audience` and `publish`. Separate minimal preparation, review and audience routes now enforce these actions without adding workspace roles. Exact mutation receipts and encrypted client drafts preserve uncertain commands; current authority and independent-keeper privacy apply before replay and derived publication diagnostics. The event `correct` action also covers scores that arrived after a scorer’s access ended, because accepting one changes an official score. Task assignments still use explicit scoring grants. Broader club/field delegation, classification/evidence authority and the full product matrix remain required.

A host record contains the declared host and an explicit `registrationOpen` policy, initially false. Opening registration allows requests for linked archers. Organizers must separately enable `guestRequests` to accept guests. An independent participant can then see that draft or active shoot, request an entry for the signed-in account and review their own entries. A guest profile by itself cannot reveal other shoots reserved for linked archers. Closing requests remains possible after acceptance. The declared host itself freezes once accepted participation depends on it; a later host correction needs its own review workflow. Workspace administrators create events and initial organizer grants. Club administration alone grants neither operation.

Registration uses requested, accepted, waitlisted, declined and withdrawn states independently of DNS, DNF and disqualification. Each registration reserves a stable entry identity; acceptance creates its scoreable entry atomically. Representation and host provenance are captured at acceptance and survive later membership changes. An explicit walk-in creates only a minimal unclaimed person plus registration and entry. Private decision reasons stay out of scoring bootstrap and audience projections.

An account’s guest request uses the server-reserved archer ID and retains a link to that account. Names, search codes and declared clubs cannot establish the link. A guest can enter another bow on the same profile. Each bow has a separate request, status and shooting entry. Neither a request nor acceptance grants membership, coaching or scoring rights.

Organizer authority uses an exact current-version private activation, excluded from portable archives. Account removal and role changes append organizer revocation alongside club and task revocation; restoring workspace membership does not reactivate earlier authority. Legacy broad editors must not overwrite managed event configuration or accepted participation behind these histories.
