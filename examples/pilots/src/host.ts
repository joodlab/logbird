import { DatabaseSync } from 'node:sqlite';
import type { EventInput } from '@logbird/sdk';

export type HostEvent = EventInput & { id: string };
export type HostRecord = Record<string, string | number | boolean | null>;

interface HostTransaction {
  get(kind: string, tenant: string, id: string): HostRecord | undefined;
  put(kind: string, tenant: string, id: string, value: HostRecord): void;
  /** True the first time a key is used. The key rolls back with the transaction. */
  once(key: string): boolean;
  /** Queues an event that is sent only if this transaction commits. */
  record(event: HostEvent): void;
}

/**
 * A fictional host product. A business change and its event commit together in SQLite, and delivery happens afterwards.
 * Logbird being down, or this process dying after the commit, delays the event and never undoes the change.
 */
export class PilotHost {
  private readonly db: DatabaseSync;
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS records (kind TEXT, tenant TEXT, id TEXT, value TEXT NOT NULL, PRIMARY KEY (kind, tenant, id));
      CREATE TABLE IF NOT EXISTS used_keys (key TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS outbox (position INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, event TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0);
    `);
  }

  get(kind: string, tenant: string, id: string): HostRecord | undefined {
    const row = this.db.prepare('SELECT value FROM records WHERE kind = ? AND tenant = ? AND id = ?').get(kind, tenant, id);
    return row && (JSON.parse(String(row.value)) as HostRecord);
  }

  transact<T>(work: (tx: HostTransaction) => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work({
        get: (kind, tenant, id) => this.get(kind, tenant, id),
        put: (kind, tenant, id, value) => {
          this.db.prepare('INSERT OR REPLACE INTO records VALUES (?, ?, ?, ?)').run(kind, tenant, id, JSON.stringify(value));
        },
        once: (key) => this.db.prepare('INSERT OR IGNORE INTO used_keys VALUES (?)').run(key).changes === 1,
        record: (event) => {
          this.db.prepare('INSERT INTO outbox (id, event) VALUES (?, ?)').run(event.id, JSON.stringify(event));
        },
      });
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  pending(): HostEvent[] {
    return this.db
      .prepare('SELECT event FROM outbox WHERE delivered = 0 ORDER BY position')
      .all()
      .map((row) => JSON.parse(String(row.event)) as HostEvent);
  }

  /** `send` resolves only once every event is acknowledged. If it rejects, all stay queued with the same ids. */
  async deliver(send: (events: HostEvent[]) => Promise<void>): Promise<number> {
    const events = this.pending();
    if (!events.length) return 0;
    await send(events);
    const mark = this.db.prepare('UPDATE outbox SET delivered = 1 WHERE id = ?');
    for (const { id } of events) mark.run(id);
    return events.length;
  }

  close() {
    this.db.close();
  }
}
