import { type ClickHouseClient, fieldMaskKey } from '@logbird/clickhouse';
import { Queue, Worker } from 'bullmq';
import { evaluateAlerts } from './alert-evaluation';
import { pruneAlerts, sendAlertEmails } from './alert-messages';
import { env } from './env';
import { recordProgress } from './progress-record';
import { connection } from './queue';
import { deliverWebhooks } from './webhook-delivery';
import { scanWebhooks } from './webhook-discovery';
import { sendWebhookDisableNotices, sendWebhookFilterReviewNotices } from './webhook-notices';
import { pruneWebhookLogs } from './webhook-retention';

export async function startWebhookQueues(ch: ClickHouseClient, key: Buffer | null) {
  const options = { connection, prefix: env.BULLMQ_PREFIX };
  const maskKey = env.BETTER_AUTH_SECRET ? fieldMaskKey(env.BETTER_AUTH_SECRET) : undefined;
  const jobs = [
    { name: 'webhook-discovery', interval: 2000, run: () => scanWebhooks(ch) },
    {
      name: 'webhook-delivery',
      interval: 1000,
      run: async () => {
        if (key)
          await deliverWebhooks(ch, {
            secretKey: key,
            maskKey,
            concurrency: env.WEBHOOKS_WORKER_CONCURRENCY,
            perEndpoint: env.WEBHOOKS_ENDPOINT_CONCURRENCY,
            failureLimit: env.WEBHOOKS_FAILURE_LIMIT,
            transport: { allowHttp: env.WEBHOOKS_ALLOW_HTTP },
          });
      },
    },
    {
      name: 'webhook-notices',
      interval: 30_000,
      run: async () => {
        await sendWebhookDisableNotices();
        await sendWebhookFilterReviewNotices();
      },
    },
    { name: 'webhook-retention', interval: 60_000, run: () => pruneWebhookLogs() },
    { name: 'alert-evaluation', interval: 60_000, run: () => evaluateAlerts(ch) },
    { name: 'alert-email', interval: 10_000, run: () => sendAlertEmails() },
    { name: 'alert-retention', interval: 3_600_000, run: () => pruneAlerts() },
  ];
  const close: (() => Promise<void>)[] = [];
  for (const { name, interval, run } of jobs) {
    const queue = new Queue(name, { ...options, defaultJobOptions: { removeOnComplete: 10, removeOnFail: 20 } });
    await queue.setGlobalConcurrency(1);
    const worker = new Worker(name, run, { ...options, concurrency: 1 });
    recordProgress(worker);
    worker.on('error', () => console.error(JSON.stringify({ event: 'webhook.worker_error', queue: name })));
    worker.on('failed', () => console.error(JSON.stringify({ event: 'webhook.job_failed', queue: name })));
    await queue.upsertJobScheduler(name, { every: interval }, { name, data: {} });
    close.push(async () => {
      await worker.close();
      await queue.close();
    });
  }
  return () => Promise.all(close.map((stop) => stop()));
}
