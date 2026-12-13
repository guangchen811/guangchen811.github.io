# Climbing With Me API

A small Cloudflare Worker with a D1 database. The static pages under
`/climbing/` (built by Hugo, served by GitHub Pages) call it for everything
that saves data or sends email:

- sign-ups through the invite link, the confirmation email, and unsubscribing
- In / Out answers and short notes
- posting, changing and cancelling sessions, with their emails
- the reminder at 18:00 Berlin time the evening before, to people who said In
- the admin sign-in link, sent only to `ADMIN_EMAIL`

Subscriber names, emails and answers live only in D1. Nothing personal is
stored in this repository.

## How it fits together

| Part | Where |
| --- | --- |
| Pages: subscribe, session, upcoming, manage, admin (home, session editor, subscribers) | `content/climbing/`, `layouts/climbing/`, `static/climbing/` → GitHub Pages at `/climbing/` |
| API, database schema | `climbing-api/src/`, `climbing-api/migrations/` → Cloudflare Worker + D1 |
| Email | Resend, called by the Worker |
| Reminders | the Worker's hourly cron; it only sends from 18:00 Berlin time |
| Tests and deploys | `.github/workflows/climbing-api.yml` |

Personal links carry a random token in the URL fragment
(`/climbing/session/#t=…&s=…`). Browsers don't send fragments to servers, so
tokens stay out of server logs, and the email address never appears in a link.
Email buttons open a page that then saves the answer, so mail scanners that
open links can't answer, confirm or unsubscribe for someone. The mail app's own
Unsubscribe button uses the one-click standard (RFC 8058) and only acts on POST.

## Setup (one time)

You need a Cloudflare account and a Resend account (both have free plans) and a
domain you can add DNS records to for sending email. The defaults below assume
`hchen.io`.

1. **Database**

   ```sh
   cd climbing-api
   npx wrangler@4 login
   npx wrangler@4 d1 create climbing --jurisdiction=eu
   ```

   Copy the printed `database_id` into `wrangler.toml`, then create the tables:

   ```sh
   npx wrangler@4 d1 migrations apply climbing --remote
   ```

2. **Email.** In Resend, add and verify the sending domain, then create an API
   key with sending access. Set `MAIL_FROM` in `wrangler.toml` to an address on
   that domain.

3. **Secrets** (stored by Cloudflare, never in the repo):

   ```sh
   npx wrangler@4 secret put RESEND_API_KEY
   npx wrangler@4 secret put SESSION_SECRET   # any long random string, e.g. `openssl rand -base64 32`
   npx wrangler@4 secret put ADMIN_EMAIL      # the address you sign in with
   ```

4. **Deploy** with `npx wrangler@4 deploy`. It prints the Worker address,
   like `https://climbing-api.<your-subdomain>.workers.dev`.
   - Put that address in `API_URL` in `wrangler.toml` and deploy again.
   - Put it in `params.climbing.apiUrl` in the site's `config.yml`.
   - Check `https://…workers.dev/api/health`: every value under `configured`
     should be `true`.

5. **Automatic deploys (optional).** To deploy from GitHub on every push to
   `main`, add the repository secrets `CLOUDFLARE_API_TOKEN` (a token with
   "Edit Cloudflare Workers" and D1 edit rights) and `CLOUDFLARE_ACCOUNT_ID`,
   then the repository variable `CLIMBING_API_DEPLOY` = `true`. Until then the
   workflow only runs the tests.

6. **First run.** Open `/climbing/admin/`, ask for a sign-in link, then go to
   Subscribers to copy the invite link. Try it with two or three friends first.

## Everyday use

- **Post a session:** Admin → New session → Post and notify. Every active
  subscriber gets one email. "Save without sending" keeps it as a draft.
- **Change it:** open it, edit, Save and notify. People who said In or haven't
  answered get a "changed" email showing old and new values.
- **Cancel:** Cancel session, with an optional reason. People who said Out
  aren't emailed.
- **Reminder:** automatic at 18:00 the evening before. For an early outdoor
  start, use Send reminder now.
- **Invite link spread too far?** Subscribers → New link. The old one stops working.

## Local development

```sh
cd climbing-api
cp .dev.vars.example .dev.vars   # fill in test values
npx wrangler@4 d1 migrations apply climbing --local
npx wrangler@4 dev                # API on http://localhost:8787
```

In another terminal, run `hugo server` at the repository root with
`params.climbing.apiUrl` set to `http://localhost:8787`.

`npm test` runs the API tests on Node 22's built-in SQLite, with email sending
mocked. They need no Cloudflare or Resend account.

## Limits worth knowing

- Resend's free plan: 100 emails a day, 3,000 a month. Past about 90
  subscribers, one busy day could pass the daily limit.
- Workers free plan: 100,000 requests a day. Emails go out through Resend's
  batch endpoint (100 per call), so posting a session to many people stays
  within the Worker's per-request limits.
