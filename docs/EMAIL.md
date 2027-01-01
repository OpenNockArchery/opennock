# Account email

The app sends two emails: a password code, and a link that confirms the address on a new hosted account. A separate Worker in `mailer/` sends both through Cloudflare Email Sending. A real password code has arrived from the live app. The confirmation link has only been tested with simulated email.

## What the mailer does

The app reaches it through a service binding named `IDENTITY_MAILER`. It has no public address.

| Call | Body | Email |
| --- | --- | --- |
| `POST https://identity-mailer.internal/password-code` | `{to,subject,text,html}` | The app writes it (`src/server/password-codes.ts`) |
| `POST https://identity-mailer.internal/verification` | `{to,url}` | The mailer writes it (`src/server/emails.ts`) |

Both emails share one layout in `src/server/emails.ts`.

- **Body:** JSON with exactly those fields, up to 16,000 bytes, and one plain address in `to`.
- **Sender:** always the configured one. A caller can't set a sender, reply address, header, copy or attachment.
- **Confirmation link:** must be `/api/auth/verify-email` on the configured account address, and must return there afterwards. Anything else is refused.
- **Name:** anyone can type any name and address when signing up, so the confirmation email starts with “Hi,” and never repeats the name.
- **Sending:** one attempt. The mailer never tries again, because the first email may already be on its way. The person can ask for another.
- **Logs:** an event name and a status, such as `{"event":"password_code_email","status":202}`. No address, code, link or provider message.

| Status | Meaning |
| --- | --- |
| 202 | Cloudflare accepted the email. This does not prove it arrived. |
| 400, 404, 405, 413, 415 | The request was wrong. Nothing was sent. |
| 422 | Cloudflare refused this message or address, for example after earlier bounces. |
| 429 | The sending limit was reached. |
| 502 | Uncertain. It may or may not have been sent. |
| 503 | Setup is incomplete, or the account or plan can't send this yet. |

The person asking for a password code sees the same reply whatever the status, so look in the logs when codes don't arrive. Sign-up also looks the same when a confirmation email fails, because the account already exists by then. The page has a **Send the email again** button, and signing in before confirming offers it too.

## Local mailbox

`scripts/local-mailbox.mjs` shows password emails on this computer instead of sending them.

1. Run `npm run build`, then `npm run local:serve`.
2. Open the address printed after `Local mailbox:`, normally `http://127.0.0.1:5174`. The page refreshes every five seconds.

It listens only on this computer, keeps the newest 20 emails in memory, and forgets them when it closes. The app uses it only when `APP_ENV` is `local`, `LOCAL_MAILBOX_URL` is a loopback address and `IDENTITY_MAILER` is not bound. `npm run dev` doesn't start it. It doesn't receive confirmation emails; those need `IDENTITY_MAILER`.

## Check the mailer without a login

```sh
npm run mailer:check
npx vitest run tests/identity-mailer.test.ts
```

The first builds the Worker and stops before deploying. The tests do the same with no saved login, then run the built file in the local Workers runtime with simulated email.

## Before it can send

These are the steps for whoever runs the deployment. They have not been verified.

1. **Choose the sending domain.** A subdomain used only for this, such as `mail.<your domain>`, is safest. If the domain has no DMARC record, Cloudflare adds one with `p=reject`. On a domain that already sends mail some other way, that could get the other mail rejected.
2. **Check the plan.** Sending to any address needs Workers Paid.
3. **Add the domain.** In Cloudflare, open **Compute > Email Service > Email Sending**, select **Onboard Domain**, choose it, review the records and select **Done**. Cloudflare adds:

   | Record | Name | Value |
   | --- | --- | --- |
   | MX, three | `cf-bounce.<domain>` | `route1`, `route2` and `route3.mx.cloudflare.net` |
   | SPF (TXT) | `cf-bounce.<domain>` | `v=spf1 include:_spf.mx.cloudflare.net ~all` |
   | DKIM (TXT) | `cf-bounce._domainkey.<domain>` | A key Cloudflare provides |
   | DMARC (TXT) | `_dmarc.<domain>` | `v=DMARC1; p=reject;`, only if there isn't one |

4. **Turn off Email preview** in the domain's settings. It starts on for new domains and keeps full messages, including codes and links, for about seven days. Leave **Drop suppressed recipients** off, so a blocked address is reported and not skipped silently.
5. **Fill in `mailer/wrangler.jsonc`.** The mailer refuses to send while these still end in `.invalid`.

   | Setting | Value |
   | --- | --- |
   | `SENDER_ADDRESS` | The sender, for example `no-reply@mail.<your domain>` |
   | `allowed_sender_addresses` | The same address |
   | `SENDER_NAME` | `Open Nock`, unless you want another name |
   | `ACCOUNT_ORIGIN` | Exactly the app's `IDENTITY_ORIGIN`, with `https://` and no final slash |

   `ACCOUNT_ORIGIN` is only for confirmation emails. Password codes work without it.
6. **Deploy the mailer first.** `npx wrangler deploy --config mailer/wrangler.jsonc`. An app that binds to a Worker that doesn't exist yet fails to deploy.
7. **Check it is private.** Under the Worker's **Settings > Domains & Routes** there should be no route or custom domain, and `workers.dev` and preview addresses should be off.
8. **Update the databases first.** Apply `migrations/0023_password_codes.sql` to a club site's database. For hosted accounts, also apply `identity-migrations/0006_password_codes.sql` to the identity database. Without the table, a request for a code looks fine but no email is sent.
9. **Bind it to the app**, then deploy the app:

   ```jsonc
   "services": [{ "binding": "IDENTITY_MAILER", "service": "opennock-identity-mailer" }]
   ```
10. **Test with your own address.** Ask for a password code. Check that it arrives, that SPF, DKIM and DMARC pass in the message details, and that the mailer logs only an event and a status.

Adding the binding has two effects: people can ask for password codes by email, and on a hosted identity service it also opens account sign-up. To turn email off, remove the binding and deploy the app again.

## Confirmed in Cloudflare's documentation

Read on 2026-12-29.

- The `send_email` binding, the `send()` fields, and errors with a `code`: [Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/).
- `allowed_sender_addresses` limits the sender. Deploying doesn't check that the domain is set up, and needs no extra token permission: [send bindings](https://developers.cloudflare.com/email-service/configuration/send-bindings/).
- The DNS records, the DMARC default, Email preview and suppressed recipients: [domain configuration](https://developers.cloudflare.com/email-service/configuration/domains/). DNS usually takes 5–15 minutes and can take 24 hours.
- Workers Paid includes 3,000 emails a month for the account, then $0.35 per 1,000. Workers Free sends only to addresses verified in the account: [pricing](https://developers.cloudflare.com/email-service/platform/pricing/).
- New accounts start with a low daily limit that grows. Cloudflare publishes no number. Messages can be up to 25 MiB with 50 recipients, far above what this uses: [limits](https://developers.cloudflare.com/email-service/platform/limits/).
- A Worker can be reachable only through a service binding, and must be deployed before the app that binds to it: [service bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/). Calls through one add no request fee: [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/#service-bindings).
- `workers_dev: false` turns off the `workers.dev` address: [workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/). `preview_urls: false` is separate: [version URLs](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/).
- Email Sending entered public beta on 2026-04-16. No page read says it has left beta: [changelog](https://developers.cloudflare.com/email-service/platform/changelog/).

`E_DELIVERY_FAILED`, `E_INTERNAL_SERVER_ERROR` and any unlisted error count as uncertain. That is this project's cautious reading; Cloudflare doesn't say whether those messages could still arrive.

## Still to check in the account

- Whether the account has Workers Paid and may use Email Sending.
- The account's daily limit, under **Settings > Limits**, and whether it covers a busy event day.
- How the dashboard offers a subdomain. The limits page counts several domains per zone, but the setup page doesn't show the steps for a subdomain.
- Which DNS and DMARC records already exist, and what else sends mail from the domain.
- Whether real messages reach common inboxes and not spam. Local tests can't show this.
- Whether anyone should receive replies. The mailer sets no reply address.
- Whether a beta service is acceptable for account recovery, or a second provider is needed.
