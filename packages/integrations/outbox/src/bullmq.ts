import { type ConnectionOptions, Queue, Worker } from 'bullmq';
import type { DrainSummary, Outbox } from './outbox';

export interface OutboxQueueOptions {
  connection: ConnectionOptions;
  /** Defaults to `logbird-outbox`. Use one queue per outbox table. */
  queueName?: string;
  /** BullMQ's own prefix. Dragonfly and Redis Cluster need a hash tag, such as `{my-app}`. */
  prefix?: string;
  /** Redis and database failures. Events stay in Postgres, and the next scheduled drain tries again. */
  onError?: (error: Error) => void;
}

export interface OutboxWorkerOptions extends OutboxQueueOptions {
  /** How often to drain without a wake-up. Defaults to 5 seconds. */
  everyMs?: number;
  onDrain?: (summary: DrainSummary) => void;
}

export interface OutboxWaker {
  /**
   * Asks a worker to drain soon. Call it after the transaction commits. It returns at once and never throws: a lost
   * wake-up only means the event waits for the next scheduled drain.
   */
  wake(): void;
  close(): Promise<void>;
}

const JOB = { removeOnComplete: 10, removeOnFail: 50 };

function openQueue({ connection, queueName = 'logbird-outbox', prefix, onError }: OutboxQueueOptions) {
  const queue = new Queue(queueName, { connection, prefix });
  queue.on('error', (error) => onError?.(error));
  let waking = false;
  const waker: OutboxWaker = {
    wake() {
      // While Redis is down, one buffered wake-up is enough.
      if (waking) return;
      waking = true;
      void queue
        .add('drain', {}, { ...JOB, deduplication: { id: 'wake' } })
        .catch((error: Error) => onError?.(error))
        .finally(() => {
          waking = false;
        });
    },
    close: () => queue.close(),
  };
  return { queue, waker };
}

/** For a process that enqueues events while another one runs the worker. */
export function createOutboxWaker(options: OutboxQueueOptions): OutboxWaker {
  return openQueue(options).waker;
}

/**
 * Drains the outbox on a schedule and on `wake()`. Jobs carry no event data: Postgres is the only copy, so losing Redis
 * delays delivery and loses nothing. Closing waits for the request in progress.
 */
export async function startOutboxWorker(outbox: Pick<Outbox, 'drain'>, options: OutboxWorkerOptions): Promise<OutboxWaker> {
  const { connection, prefix, onDrain, onError, everyMs = 5000 } = options;
  const { queue, waker } = openQueue(options);
  const stopping = new AbortController();
  const worker = new Worker(
    queue.name,
    async () => {
      const summary = await outbox.drain({ signal: stopping.signal });
      onDrain?.(summary);
      return summary;
    },
    { connection, prefix },
  );
  worker.on('error', (error) => onError?.(error));
  worker.on('failed', (_job, error) => onError?.(error));
  const close = async () => {
    stopping.abort();
    await worker.close();
    await waker.close();
  };
  try {
    await queue.upsertJobScheduler('drain', { every: everyMs }, { name: 'drain', data: {}, opts: JOB });
  } catch (error) {
    await close();
    throw error;
  }
  return { wake: waker.wake, close };
}
