# Contributing

## Set up

Follow [Run it locally](README.md#run-it-locally).

## Run the checks

```sh
npm run check
npx playwright install chromium webkit
npm run test:browsers -- --each-once
```

`npm run check` checks types and runs the unit and server tests. The browser tests use simulated phones. They do not replace a check on a real phone, so say what you did and did not try.

## Pull requests

Pull requests run tests automatically. They also need approval before they are merged.

## Rules

Read the rules in [AGENTS.md](AGENTS.md) before you change anything. They cover data protection, scoring records, permissions, testing and honest status.

Report security problems privately. See [SECURITY.md](SECURITY.md).
