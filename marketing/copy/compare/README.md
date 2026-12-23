---
title: Compare audit log tools — Logbird
description: Logbird compared with Retraced, WorkOS Audit Logs, Pangea Secure Audit Log and PgStack (formerly Bemi), with sources and dates.
path: /compare
---

Page text renders from `apps/www/src/content/compare.ts` (the cards from `apps/www/src/content/comparisons.ts`); edit it there. This file is the brief: jobs, sources and owner notes.

# Compare

## intro

- **id:** `intro`
- **eyebrow:** Compare
- **heading (H1):** How Logbird compares.
- **body:** These pages compare Logbird with other audit tools, using facts we could check in official docs,
  pricing pages and repositories. Each page says when the other tool is the better fit. We checked the facts about
  the other tools on 23 December 2026 and list every source. If something has changed, tell us and we'll correct
  it.
- **visual:** none

## list

- **id:** `list`
- **eyebrow:** Which tool fits
- **heading:** When each tool fits.
- **data:** one card per comparison (name, one-line description, "Fits when: …" and a "Logbird and … compared" link) is
  rendered from `apps/www/src/content/comparisons.ts` (`card`, `fit`), its only source.
- **body:** **Logbird.** Fits when: your events must stay on your own servers, you want to send events without
  defining schemas first, and your team needs a console to search them.
- **visual:** none

## method

- **id:** `method`
- **eyebrow:** How we compare
- **heading:** Our rules for these pages.
- **bullets:**
  - Official sources only: product docs, pricing pages, licence files and repositories.
  - Each claim about another tool lists its sources, with the date we checked them. Logbird cells describe the
    current release, and say so when a feature is not in a published release yet.
  - Anything we couldn't verify is left out of the tables and listed as unverified.
  - No logos. Product names are used only to identify the products, as their owners write them.
  - We say where Logbird has gaps, too.
- **shared page furniture (every comparison page):** table lead "Each claim about another product links to its source
  below. Anything we couldn't verify is left out."; eyebrow "Checked 23 December 2026"; sources lead "All accessed
  23 December 2026. If something has changed, tell us and we'll fix it."; buttons "Report an outdated fact" → `/contact`
  and "All comparisons" → `/compare`; the unverified list under "What we couldn't verify", prefixed "Left out of the
  table:"; and the small print below.
- **small print:** All product names are trademarks of their respective owners. Logbird isn't affiliated with or
  endorsed by any of them.
- **visual:** none
