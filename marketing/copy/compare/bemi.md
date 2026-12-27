---
title: Logbird and PgStack Audit (formerly Bemi) compared
description: PgStack Audit, formerly Bemi, records row changes in Postgres tables. Logbird records the actions your app sends. Compared with sources and dates.
path: /compare/bemi
---

Page text renders from `apps/www/src/content/comparisons.ts` (the facts and sources) and `apps/www/src/content/compare.ts` (the page furniture); edit it there. This file is the brief: jobs, sources and owner notes.

# Logbird and PgStack Audit (formerly Bemi)

## summary

- **id:** `summary`
- **eyebrow:** Compare
- **heading (H1):** Logbird and PgStack Audit (formerly Bemi)
- **body:** PgStack Audit records changes to rows in Postgres tables. It reads the write-ahead log, so it captures
  inserts, updates and deletes made by your application, by scripts and by SQL clients. You choose which tables to
  track. Optional ORM integrations add context such as the user or the API endpoint. Logbird records the actions
  your code sends, including actions that never touch your database. [B1, B4]
- **category note (shown as a callout titled "Bemi is now PgStack"):** PgStack announced the new name on 17
  December 2026, and bemi.io redirects to pgstack.io. Bemi's core repository is archived and no longer maintained.
  PgStack has two products: Audit records row changes, and Access gives people temporary, recorded database access.
  This page covers Audit. [B2, B3, B8]
- **visual:** diagram: two lanes. Top lane, "PgStack Audit": app → Postgres → WAL → PgStack → `changes` table (rows: table,
  primary_key, operation, before, after, context). Bottom lane, "Logbird": app code → `audit('booking.cancelled')` →
  Logbird → explorer (actor, tenant, executor, targets, changes). No logos.

## table

- **id:** `table`
- **heading:** At a glance
- **data:** the "At a glance" table is rendered from `apps/www/src/content/comparisons.ts`, its only source.

- **visual:** none

## choose-them

- **id:** `choose-pgstack`
- **heading:** When to choose PgStack Audit
- **bullets:**
  - You want **row changes in Postgres captured automatically**, without adding code for each one.
  - You need **before-and-after values** for changes made by scripts, migrations or SQL clients outside your
    application.
  - You want to **query row history with SQL or your ORM**.
- **visual:** none

## choose-us

- **id:** `choose-logbird`
- **heading:** When to choose Logbird
- **bullets:**
  - You want to record **sign-ins, refused requests, failed payments and exports**, or queue work that changes no
    table.
  - Your data is in **more than one store**, or outside Postgres.
  - You need the **actor, the executor and the impersonator** on each event, with operation trees across requests
    and jobs.
  - You want an **MIT-licensed audit log you can host yourself**, with retention controls included.
- **cta:** Self-host it → `/self-hosting` · Join the waitlist → `/contact`
- **visual:** none

## sources

- **id:** `sources`
- **heading:** Sources
- **data:** the numbered sources are rendered from `apps/www/src/content/comparisons.ts`, its only source.
- **data:** what we couldn't verify is rendered from `apps/www/src/content/comparisons.ts`, its only source.
- **visual:** none
