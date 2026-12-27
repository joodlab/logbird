---
title: Logbird and Retraced compared
description: Retraced is a self-hosted Apache-2.0 audit log service with a React viewer. Compared with Logbird, with sources and dates.
path: /compare/retraced
---

Page text renders from `apps/www/src/content/comparisons.ts` (the facts and sources) and `apps/www/src/content/compare.ts` (the page furniture); edit it there. This file is the brief: jobs, sources and owner notes.

# Logbird and Retraced

## summary

- **id:** `summary`
- **eyebrow:** Compare
- **heading (H1):** Logbird and Retraced
- **body:** Retraced is an open-source audit log service from Replicated and BoxyHQ. It has an API to send events,
  a React viewer where your customers can search and export their own events, and an Enterprise API their IT teams
  can read events from. It runs on Postgres with optional Elasticsearch, and you deploy it yourself. Retraced's
  viewer is published on npm. Logbird's embeddable history views are not in a published release yet. [S1, S2, S3,
  S4, S14]
- **visual:** none

## table

- **id:** `table`
- **heading:** At a glance
- **data:** the "At a glance" table is rendered from `apps/www/src/content/comparisons.ts`, its only source.

- **visual:** none

## choose-them

- **id:** `choose-retraced`
- **heading:** When to choose Retraced
- **bullets:**
  - You want a **published viewer to embed in your React app**, so customers can search and export their own
    events.
  - Your customers' IT teams need a **programmatic API of their own** to pull their events.
  - You prefer **Apache-2.0**, or you already run Postgres and Elasticsearch and want the audit log there too.
  - You want a project with **a longer release history**. Logbird's first release was v`<first release>`, on
    `<first release date>`.
- **visual:** none

## choose-us

- **id:** `choose-logbird`
- **heading:** When to choose Logbird
- **bullets:**
  - You want to **start with only an action name** and add recommended fields later.
  - Your team needs an **operator console** that can follow actors, tenants, workers and records, and show
    operation trees with retries.
  - You need a **retention period for each project**, a preview of what will be deleted, and permanent deletion.
  - You want events stored in **ClickHouse**, with a SQL `WHERE` mode in the console.
- **cta:** Self-host it → `/self-hosting` · Join the waitlist → `/contact`
- **visual:** none

## sources

- **id:** `sources`
- **heading:** Sources
- **data:** the numbered sources are rendered from `apps/www/src/content/comparisons.ts`, its only source.
- **data:** what we couldn't verify is rendered from `apps/www/src/content/comparisons.ts`, its only source.
- **visual:** none
