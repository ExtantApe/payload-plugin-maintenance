# Test audit

Newest first.

## 2026-12-20: the page, the global, and the gate's paths, options and cookies

- No change in `src/`. 26 tests added to `test/maintenance.test.ts` (25 before, 51 after, `npx vitest run`; typecheck clean). Run in the cloud, not on the owner's Mac, because no device was linked.
- Now covered: blank and trimmed page fields and defaults; paragraph breaks under any line ending; escaping of the language, title and quotes; which colour forms are accepted and which refused, in both schemes; the global's four fields and limits, slug and group, and the plugin keeping the site's other globals; `adminUsersOnly` with odd users and configs; and, in the gate, open paths matching only an exact path or one beneath it (`/administrator` and `/apiary` stay closed), custom admin and API routes, the query string, every method, HEAD without a body, `Retry-After`, the brand, language and theme, the cookie rules (name, value, a value holding `=`, a cookie jar), a cache time of zero, what a custom reader is handed, unclear and renamed environment variables, forced-off never reading the switch, the REST address with an encoded slug, and a non-OK answer leaving the site open.
- Mutation checks in copies: ten changes (a loose path prefix, a fixed `Retry-After`, an empty cookie counting, a cookie value cut at `=`, a body on HEAD, a quote left unescaped, paragraphs split on a bare double newline, the language default, the heading limit, an empty admin collection counting) each fail a new test. One survived at first (the cookie value cut at `=`) and got its own assertion. The source was restored exact.
- Found no bugs. Still open: a real Next.js proxy.

## 2026-12-13: 14-day check

Suite: 24 tests before, 25 after (`npx vitest run`), and the typecheck passes.

- Changes since 2026-11-27: two doc comments in `src/gate.ts`, the 0.3.0 changelog and decisions entries (covered by the entry below), the release workflow, `RELEASING.md`, the README and package metadata. There are no behavior changes.
- **Production falls back to the deployment's address when the production domain is absent:** already covered by "comes from the option, then SITE_MAINTENANCE_ORIGIN, then the Vercel system values".
- **Gap added:** `adminRoute` set to `''` or `'/'` opens every path, as the option's comment says, even with the switch on and with `SITE_MAINTENANCE=on`. Now covered by "opens every path when adminRoute is empty or "/", even when the switch or the environment says closed", with a control case where `/admin` still closes the site. The test was drafted by Codex, and a session read the diff.
- Gaps skipped: the workflows (CI configuration, checked when they run).

## 2026-11-27: the configured site address

Suite: 12 tests before, 24 after (`npm test`, run twice). Run against the 0.2.0 `src/gate.ts`, 11 of the 12 new tests fail; the same-address redirect test passes on both, and guards against losing that. The `apiRoute` and startup-log tests also fail against the first version of this change, before those two checks were added.

| Promise | Tests ("the address the gate reads from") |
| --- | --- |
| Only the configured address is read, with one cached answer, whatever the request names | "is the configured one…" |
| Order: option, `SITE_MAINTENANCE_ORIGIN`, Vercel values (production and elsewhere); Vercel names ignored off Vercel | "comes from the option…" |
| An `apiRoute` that would leave the configured address: nothing is requested, so the Vercel secret isn't sent; the log leaves the value out | "sends nothing when `apiRoute`…" (stand-in `fetch`) |
| An unusable address or `apiRoute` is logged when the gate is built, once; a usable setup or a custom reader logs nothing then | "logs an unusable setup…" |
| Missing address: no request, site open, reason logged once; the environment can still close it | the two "when missing…" tests |
| Invalid address: reported without echoing it, no fallback | "when unusable…" |
| A custom reader gets the configured address or an empty string | "is what your own reader gets…" |
| Logs leave out other errors' messages and the Vercel secret; a new failure after a good read is logged again | "logs a failed read…" |
| Redirects to another address aren't followed; same-address ones are; loops stop | the three "redirects…" tests (real servers on 127.0.0.1, closed after each) |

- The earlier REST test now passes `origin`.
- Gaps skipped: a real Next.js proxy (Node and Edge runtimes handle `fetch` redirects and `process.env` themselves, and decide when the proxy module loads and so when the startup line appears), and the real values Vercel sets. Both need a running install.

## 2026-11-26: 14-day check

- Changes since 2026-11-11: the 0.2.0 release (4988c3a), EXTANT APE named in the LICENSE (7d6c8ab), the move to `@extantape` (6c0e643, which changes one package name in a doc comment in `src/index.ts`), and two docs edits (6ade67b, ba1fd25). Nothing in `test/` changed.
- Behavior unchanged; the suite passes (12 tests), and so does the typecheck.
- Gaps: none new.

## 2026-11-11: the default closes to admin users only

Suite: 11 tests before, 12 after (`npx vitest run`, unit tests with fake requests; no Payload instance).

- **The change.** `access` unset now means `adminUsersOnly`: the signed-in user's `collection` must equal `req.payload.config.admin.user`. It returns exactly `true` or `false`. A member of a second auth collection, nobody signed in, a user with no collection, and a request with no admin collection to compare with are all refused.
- **Tests.** "lets only users of the admin collection close the site by default…": member refused, admin allowed, a renamed admin collection (`staff`) honored, `users` refused when the admin collection is `staff`, no user / no collection / no config refused, and the plugin's own global uses the same default.
- **Mutation checks.** 3, each a Python string replace restored byte for byte (SHA-256 checked); all 3 fail the suite: the old any-signed-in default; the collection comparison dropped; a missing `admin.user` treated as `users`.
- **Skipped.** A site-supplied `access` is documented as a Payload `Access` that may return a query and goes to Payload unchanged, so the exact-`true` and throw cases belong to Payload's own handling, not this plugin. Payload's global REST route is framework internals; the default wasn't checked in a running Payload admin.

## 2026-11-09: first audit (0.1.0)

| Promise (README) | Tests (`test/maintenance.test.ts`) |
| --- | --- |
| Closed site answers 503 with Retry-After and no-store | "closes site pages with a 503…" |
| Admin and API always open | same test (admin, collections, API paths) |
| Signed-in people pass; `bypassCookie: false` lets nobody through | "lets someone signed in through…" |
| Environment forces on/off; `envVar: false` ignores it | "lets the environment force it either way", "reads only clear on/off values" |
| Open when off or never readable | "stays open when off…" |
| 10-second reuse; last answer stands on a failed read | "reuses a read…" |
| Reads `/api/globals/<slug>` with the Vercel bypass header | "reads the global over REST…" |
| Admin text shown as plain text; colours can't break out | "escapes everything…", "falls back to plain default words…" |
| Global readable by anyone, editable through `access` (default signed in); one per config | "is readable by anyone…", "adds itself once…" |

- Gaps added: none beyond the above (all written with the code).
- Gaps skipped: Payload's own global REST route and admin rendering (framework internals). A real install in a site is the next check, outside this repo.
