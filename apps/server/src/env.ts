import { DEFAULT_ALERT_RULES_PER_PROJECT, parseWorkspacePlans } from '@logbird/contracts';
import { webhookSecretKey } from '@logbird/database/webhooks';
import { createEnv } from '@t3-oss/env-core';
import { z } from 'zod';
import { loadManifestSigner } from './manifest-signer';
const monthlyLimit = z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(0).optional());
export const env = createEnv({
  server: {
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    REDIS_URL: z.url(),
    /** Trusted proxy hops in front of the API (false/empty = 0, true = 1); see client-address.ts. */
    TRUST_PROXY: z
      .string()
      .optional()
      .refine((v) => v === undefined || /^(true|false|\d+)?$/i.test(v.trim()), 'TRUST_PROXY must be false, true or a hop count'),
    BULLMQ_PREFIX: z.string().default('{logbird}'),
    TRUSTED_ORIGINS: z.string().default(''),
    /** Auth calls per peer; public authentication failures per peer; valid public calls per project and kind. */
    AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(30),
    /** One-time codes per email address, whatever client asks: requested per hour and per day, tried per hour (otp-budget.ts). */
    AUTH_OTP_SENDS_PER_ADDRESS_PER_HOUR: z.coerce.number().int().min(1).default(10),
    AUTH_OTP_SENDS_PER_ADDRESS_PER_DAY: z.coerce.number().int().min(1).default(30),
    AUTH_OTP_ATTEMPTS_PER_ADDRESS_PER_HOUR: z.coerce.number().int().min(1).default(20),
    PUBLIC_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(600),
    INGEST_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(3000),
    READ_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(1200),
    /** Viewer tokens minted per key per minute (#138). */
    VIEWER_TOKEN_MINT_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(600),
    /** Reads per minute with viewer tokens, per minting key and tenant (they also count toward the project read limit). */
    VIEWER_READ_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(300),
    /** Alert rules per project (#139): each one is evaluated every minute. */
    ALERT_RULES_PER_PROJECT: z.coerce.number().int().min(1).max(200).default(DEFAULT_ALERT_RULES_PER_PROJECT),
    /** Per workspace and UTC calendar month; unset or empty is unlimited. scripts/workspace-limits.ts sets one workspace's own. */
    WORKSPACE_MONTHLY_EVENT_LIMIT: monthlyLimit,
    WORKSPACE_MONTHLY_QUERY_LIMIT: monthlyLimit,
    /** Named sets of limits an operator assigns to workspaces (#98); WORKSPACE_PLANS is ignored while this is off. */
    WORKSPACE_PLANS_ENABLED: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    WORKSPACE_PLANS: z.string().optional(),
    PORT: z.coerce.number().int().min(1).max(65_535).default(4601),
    GEOIP_DATABASE_PATH: z.string().optional(),
    /** Request metrics on a port of their own, without authentication. Unset or empty: neither collected nor served. */
    METRICS_PORT: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(1).max(65_535).optional()),
    METRICS_HOST: z.preprocess((v) => (v === '' ? undefined : v), z.string().default('127.0.0.1')),
    APP_URL: z.url(),
    BETTER_AUTH_SECRET: z.string().min(32),
    WEBHOOK_SECRET_KEY: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z
        .string()
        .refine((v) => {
          try {
            webhookSecretKey('', v);
            return true;
          } catch {
            return false;
          }
        }, 'WEBHOOK_SECRET_KEY must be base64 encoding of 32 bytes')
        .optional(),
    ),
    /** Optional: signs a manifest for every completed export (docs/export-evidence.md). */
    LOGBIRD_INTEGRITY_SIGNING_KEY: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z
        .string()
        .refine((v) => {
          try {
            loadManifestSigner(v);
            return true;
          } catch {
            return false;
          }
        }, 'LOGBIRD_INTEGRITY_SIGNING_KEY must be base64 of a PKCS#8 DER Ed25519 private key')
        .optional(),
    ),
    WEBHOOKS_ALLOW_HTTP: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    CLICKHOUSE_URL: z.url(),
    CLICKHOUSE_DATABASE: z.string(),
    CLICKHOUSE_USER: z.string(),
    CLICKHOUSE_PASSWORD: z.string(),
    CLICKHOUSE_QUERY_USER: z.string().optional(),
    CLICKHOUSE_QUERY_PASSWORD: z.string().optional(),
  },
  runtimeEnv: process.env,
});
export const workspacePlans = parseWorkspacePlans(env.WORKSPACE_PLANS_ENABLED, env.WORKSPACE_PLANS);
