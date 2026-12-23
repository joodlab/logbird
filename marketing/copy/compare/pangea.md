---
title: Logbird and Pangea Secure Audit Log compared
description: Pangea Secure Audit Log is a hosted audit log with cryptographic proofs, owned by CrowdStrike. Compared with Logbird, with sources and dates.
path: /compare/pangea
---

Page text renders from `apps/www/src/content/comparisons.ts` (the facts and sources) and `apps/www/src/content/compare.ts` (the page furniture); edit it there. This file is the brief: jobs, sources and owner notes.

# Logbird and Pangea Secure Audit Log

## summary

- **id:** `summary`
- **eyebrow:** Compare
- **heading (H1):** Logbird and Pangea Secure Audit Log
- **body:** The Pangea Secure Audit Log documentation describes a hosted service with tamper evidence. Each event
  goes into a Merkle tree, and the tree's root hashes are published to Arweave, a public ledger. Search results can
  include a proof for each event, and events can be signed. Logs move through hot, warm and cold storage. A React
  viewer lets your customers search their logs and check the proofs. Logbird has no tamper evidence. [P1, P2, P3,
  P4, P9]
- **status note (shown as a callout titled "Ownership and availability on 23 December 2026"):** CrowdStrike
  completed its acquisition of Pangea on 26 September 2025. Pangea's Secure Audit Log service page and signup page
  now redirect to CrowdStrike's Falcon Guardian page, which doesn't mention Secure Audit Log. The Secure Audit Log
  documentation is still online. We couldn't confirm that new customers can buy the service. Ask CrowdStrike before
  you choose it. [P5, P6, P7]
- **visual:** none

## table

- **id:** `table`
- **heading:** At a glance
- **data:** the "At a glance" table is rendered from `apps/www/src/content/comparisons.ts`, its only source.

- **visual:** none

## choose-them

- **id:** `choose-pangea`
- **heading:** When to choose Pangea Secure Audit Log
- **bullets:**
  - You need **cryptographic proof** that audit events haven't been changed, with verifiable published roots.
  - You want **event signing** with managed or imported keys.
  - You want a **ready-made, embeddable viewer** that also verifies integrity.
  - You want **hot, warm and cold storage** in a hosted service.
- **visual:** none

## choose-us

- **id:** `choose-logbird`
- **heading:** When to choose Logbird
- **bullets:**
  - Your events must **stay on your own servers**, under an MIT licence.
  - You want to **start with only an action name** and add fields later.
  - Your team needs an **operator console** with entity pages, operation trees, workers and retries, and SQL.
  - You want **SQL-level questions** answered against your own ClickHouse, under limits you can read in the code.
    <!-- private build: "under documented limits" -->
- **cta:** Self-host it → `/self-hosting` · Join the waitlist → `/contact`
- **visual:** none

## sources

- **id:** `sources`
- **heading:** Sources
- **data:** the numbered sources are rendered from `apps/www/src/content/comparisons.ts`, its only source.
- **data:** what we couldn't verify is rendered from `apps/www/src/content/comparisons.ts`, its only source.
- **visual:** none
