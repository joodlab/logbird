# Public demo media

Captured on 2026-11-09 from the real local console and API against Postgres, ClickHouse, Dragonfly and Mailpit. No mocked responses or production systems. The additive capture fixture creates a new Acme workspace with StayDesk (18,000 events) and Ledger demo (1,000 events), using the `staydesk` seed profile spread over seven days. Each run has a distinct workspace slug and a fictional `example.com` login named Demo operator; no existing workspace is reset.

`marketing/media/staydesk/` contains WebP stills at 1440×900 (desktop) and 390×844 (phone), including light/dark explorer, overview, changes, SQL and phone views. `walkthrough.gif` and `walkthrough.webm` contain the same short journey: real email OTP sign-in, overview, explorer search, event detail with a changes diff, and live tail receiving three newly ingested fictional bookings. The original Playwright recording remains ignored under `.tmp/`.

Since 2026-11-23 (design pass 2) every shot has a real dark-theme capture as well, and two shots serve the landing page:
`explorer-hero` (the explorer with the visible query `-actor.type:system`, desktop and phone, the phone one at 2x
because it sits above the fold; the site's tests compile the query) and `export-record` (a real completed `jsonl-evidence` export's record in Workspace activity). The record's
attribute table truncates long keys and the digest, so the capture opens its raw payload and keeps two real regions of
the same screen, each cut on whole lines: the sheet's sticky header (the record's title, `export.completed` and its
time), then the raw payload box from its `"attributes"` line to `receivedBefore` (on a phone, to the last whole line
inside the box). The export is downloaded through the console's own API during the capture; nothing on the
page is edited. `tenant-summary` is a crop of `tenant-{light,dark}` (box 250, 70 to 1410, 495): the account's header,
counts and "who did it" panel (`tenant-account` keeps its 2026-11-09 crop and size). `event-detail` is the sheet panel of
`event-sheet-{light,dark}` (box 801, 0 to 1440, 860). A shot that gains a dark variant is replaced in light and dark
together, from one fixture, so both themes show the same data. The 2026-11-09 stills that showed the capture machine's
time zone (overview, explorer, event sheet, SQL and their phone views) were recaptured in UTC on 2026-11-23.

On 2026-12-13 the tenant and retention images were captured together from a new fictional StayDesk workspace in UTC.
The customer summary and retention settings now use 390 × 844 phone captures in both themes below 640 px.

## Reproduce

Install the Node and pnpm versions in [package.json](../../package.json) and ffmpeg. Follow [CONTRIBUTING](../../CONTRIBUTING.md) to configure `.env`, migrate your local services and start the API and console. Mailpit must be available at `http://127.0.0.1:8025`. In a second terminal, from the repository root:

```sh
pnpm --filter @logbird/app exec playwright install chromium
node --env-file=.env --import tsx apps/app/scripts/prepare-media.ts
node apps/app/scripts/capture-media.mjs
CAPTURE_VIDEO=1 node apps/app/scripts/capture-media.mjs
VIDEO_START=1.0 node apps/app/scripts/encode-media.mjs
pnpm --filter @logbird/www assets:versions
pnpm --filter @logbird/www test
pnpm --filter @logbird/www build
```

On PowerShell, set `$env:CAPTURE_VIDEO='1'` before the video command, then remove it with `Remove-Item Env:CAPTURE_VIDEO`. Encode with `$env:VIDEO_START='1.0'; node apps/app/scripts/encode-media.mjs`, then `Remove-Item Env:VIDEO_START`. `BASE_URL`, `MAILPIT_API`, `OUT_DIR` and `FFMPEG` may override local endpoints, screenshot output and the encoder executable. Capture state in `.tmp/media-fixture.json` contains a private fixture ingest key: never print or commit it. The capture browser always closes in `finally`. Stop all servers/workers you started; leave shared backing services and other contributors' fixtures intact.

The walkthrough (`walkthrough.gif`, `walkthrough.webm`) was re-recorded in UTC on 2026-11-23 and encoded with
`VIDEO_START=1.0`: sign-in is faster than in 2026-11-09, and the old 5.8 s start cut the sign-in and the overview.
Review the raw recording before choosing the start, and keep the GIF under the 6,000,000-byte budget.

## Media URLs carry a content version

`/media/*` is cached for a day (plus a week of stale-while-revalidate) by the CDN and by browsers, so a file replaced
under the same name would keep being served old. Every URL the site writes to a media, brand, manifest or OG file carries its content version
(`?v=`, `apps/www/src/lib/asset-url.ts`), from `apps/www/src/lib/asset-versions.ts`. After replacing a capture or the
video, run `pnpm --filter @logbird/www assets:versions` and commit the result: the media build and a test refuse stale
versions. After a deploy, `check:live` fetches every media URL as written and with a random query, and fails if the bytes
differ.

## Capture rules

- **Time zone:** the capture browser runs in UTC (`timezoneId: 'UTC'`, `locale: 'en-US'`). The console labels times with
  the browser's time zone, so a capture in the machine's zone would show where it was taken.
- **Real data only:** never edit values on the page before a shot. Fixture ids and digests are fictional fixture data.
- **Dark variants:** real dark-theme captures of the console (`colorScheme: 'dark'`), never inverted or filtered light ones.

## Encoding and review

The encoding script scales to 1200 px, trims browser startup (override `VIDEO_START` after reviewing a new recording) and plays the journey at 1.2?, uses a 12 fps / 128-color `palettegen` + `paletteuse` GIF, removes video metadata, and refuses a GIF over 6,000,000 bytes. Inspect the complete animation and all stills after every recapture. Confirm that the changes diff is visible, live events really arrive, all identities are fictional, and no keys, personal paths or real email addresses appear. The rejected-SQL still intentionally exercises a 422 validation response; other API and console errors fail capture.

This curated set is roughly 8 MB combined. It is stored as ordinary Git blobs, including the GIF, so GitHub renders the README and clean clones can build the site without Git LFS. Do not add raw recordings or bulk QA output. The manifest and Turbo inputs cover both media directories; tests check source bytes and the GIF budget, and the site build checks image dimensions.
