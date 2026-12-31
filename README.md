# Open Nock

Open Nock is a web app for archery clubs to record and check scores. Scorers use their phones. A prepared phone keeps scoring when the network drops and sends the scores when the app is open and connected again.

[Website](https://opennock.com) · [User guide](https://opennock.com/docs/) · [Open the app](https://ontarget.opennock.com) (you need an invitation)

## Status

Open Nock is still in development. It is not a finished release.

- It is tested with automated tests and with phone browsers simulated on a computer.
- It has **not** been verified on physical phones.
- It has **not** been verified with large real tournaments.
- It runs on Cloudflare for a small invited group. Its limits and cost with many clubs have not been measured.

See the [roadmap](docs/ROADMAP.md) for what works and what is planned.

## Run it locally

You need Node 24 or newer. The automated tests on GitHub use Node 26.8.1.

```sh
npm ci
npm run local:setup
npm run dev
```

Open `http://localhost:5173`. The first setup creates the first adult administrator. Later accounts need a club invitation.

You do not need a Cloudflare account. Local data stays in `.wrangler/` and the local secret stays in `.dev.vars`. Neither is committed. Keep both if you want to keep your data.

To run the built app, which includes offline use:

```sh
npm run build
npm run local:serve
```

## Run the tests

```sh
npm run check
npx playwright install chromium webkit
npm run test:browsers -- --each-once
```

`npm run check` checks types and runs the unit and server tests. The last command builds the app and runs every browser test once. Leave out `-- --each-once` to run each test on every screen where it can behave differently, or use `-- --all-devices` for every screen.

## Documentation

- [User guide](https://opennock.com/docs/): set up a club, score rounds, publish results and coach.
- [Running it on your computer](docs/RUNNING.md): offline use, tests and restores.
- [Roadmap](docs/ROADMAP.md)
- [API contract](docs/API.md)
- [Mobile operation and acceptance](docs/MOBILE.md)
- [Clubs and permissions](docs/CLUB-AUTHORITY.md)
- [Connecting separate sites](docs/CONNECTED-SITES.md) (design only)
- [Account email](docs/EMAIL.md)
- [Contributing](CONTRIBUTING.md)
- [Security](SECURITY.md)

## License

GNU Affero General Public License version 3 only (AGPL-3.0-only). See [LICENSE](LICENSE).
