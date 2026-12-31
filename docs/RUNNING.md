# Running Open Nock on your computer

This page is for people who run or change the app. To learn how to set up a club, score a round or publish results, read the [user guide](https://opennock.com/docs/).

Install the app first. The [front page](../README.md#run-it-locally) has the steps.

## Your data

- The database and uploaded files are in `.wrangler/`.
- The private settings are in `.dev.vars`.

Git ignores both. Keep them if you want to keep your data. Don't share them.

Password emails from a local run aren't sent. They appear in a mailbox page on your computer, and the app prints its address when it starts. See [account email](EMAIL.md).

## Offline use

`npm run dev` doesn't install the offline app. To try offline use, run the built app:

```sh
npm run build
npm run local:serve
```

Before you go offline, open the connection indicator and check that it says "Offline app prepared". A browser can still clear its storage later, so this is not a permanent guarantee.

- Scores saved on a device are encrypted with the password that was used there.
- Signing out keeps scores that haven't been sent. Clearing the browser's site data deletes them.
- An update waits until every Open Nock window is closed, so it can't interrupt scoring.

## Browser tests

`npm run test:browsers` builds the app and runs every browser test, several at a time. Each test runs on a phone in each browser and on a desktop, and on a tablet if it has its own layout there.

```sh
npm run test:browsers -- --all-devices                                # every test on every screen
npm run test:browsers -- club-round mobile/events:iphone-webkit       # only the tests you name
```

Each test gets its own server and database, so your own data is never touched. Only failures leave files, in `.local/batch/`. Add `--keep` to keep every screenshot.

These tests use simulated phones. See [mobile operation and acceptance](MOBILE.md) for what still needs a real one.

## Test a full restore

```sh
node scripts/restore-drill.mjs
```

This starts two temporary copies of the app on ports 4181 and 4182, exports made-up data from one, restores it into the other and compares them. It leaves a report in `.local/restore-drill/`.

## Exports and restores

- An export holds private records. It leaves out passwords and sign-ins.
- A full restore needs a new installation with only its owner account, no club records and no pending invitations. Any other target is refused.
- After a restore, invite the adults again and assign their scoring access again.

## Use another address

To open a local copy from other devices at a name such as `https://open.example.test`, you need three things on your network:

- a DNS name that points to the computer running the app
- a certificate that every device trusts
- a reverse proxy to the app

Set `APP_ORIGIN` in `.dev.vars` to that exact address. The app refuses sign-ins and changes from any other address. This setup has not been tested.

## Check that it is healthy

`/api/ready` answers when the app is ready. Administrators can open **System health** in the app for received scores, conflicts, refused requests and the last export. It can't show scores that an offline device hasn't sent.
