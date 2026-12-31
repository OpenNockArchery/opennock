# Roadmap

This page says what works, what is planned and what has not been verified. It promises no dates.

The first goal is complete club scoring. Tournaments, connected sites and more formats come after that. A hosted service, where a club needs no Cloudflare account, is also planned.

## What works

These parts are built and have been tested on a local computer. A few, such as scoring one round from several phones at once, were also tested on Cloudflare. Several are still incomplete, as listed under [What is planned](#what-is-planned).

- Scoring on phones, including offline. A mark is saved on the device before the app says it is saved. The server confirms what it has received.
- One or two scorekeepers for each archer. A second keeper's record stays hidden until the round's rules allow a comparison.
- Rounds with fixed rule versions. Rule changes after the start need a reason.
- Groups, lanes and moves between them during a round.
- Participant fields and divisions.
- Corrections that keep the earlier history.
- Coaching: private and shared notes, goals, round review and saved comparisons.
- Views for participants, spectators and a venue screen, plus a QR code and printable PDF.
- Publishing results, including in steps for larger rounds.
- Export of a site and restore into a new one.
- Club and archer downloads, and import of a club into a new, empty one.
- Password reset by an emailed code, or by a link from the workspace owner.
- Changing what a member can do, and removing or restoring them.
- Practice scoring without an event.
- Several clubs in one workspace, event hosts, registration, visiting archers and organizer permissions.
- Parts of the hosted service: one account across workspaces, invitations, role changes and ownership transfer.

## What is planned

- Finish the paper score workflow, including several cards on one page and fixing which scan belongs to which record.
- Division-specific scoring and tie rules, and more control over division setup.
- More coaching features, such as selected sharing, season defaults and goals based on attendance.
- Club-level permission for participant fields.
- Safer handover of shared devices.
- Larger events and larger restores.
- Tournaments: guests, ties and shoot-offs, matches, byes and advancement.
- Connected sites. See the [design](CONNECTED-SITES.md). It is not built.
- More formats, such as field, 3D and team rounds.
- A finished hosted service with sign-up, recovery and support.
- A packaged way for a club to run its own copy.

## What is not verified yet

- Physical phones, including screen lock, app suspension and storage failures.
- Large real tournaments.
- Capacity, speed and cost on Cloudflare with many clubs or a large event.
- Offline use over trusted HTTPS on a local network.
- Screen readers, keyboard use and zoom across supported devices.
- Restore and upgrade with large amounts of data.
- Hosted sign-in and email delivery in a real deployment.
