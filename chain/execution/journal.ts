import assert from "node:assert/strict";
import { Client } from "pg";

export class Journal<T> {
  private client: Client;
  private next = 1;

  constructor(connectionString: string, onError: (error: Error) => void) {
    this.client = new Client({
      connectionString,
      connectionTimeoutMillis: 5000,
      query_timeout: 10000,
    });
    this.client.on("error", onError);
  }

  async bind(genesis: string) {
    await this.client.connect();
    // The session owning the lock must also perform every append. Never reconnect without replay.
    const lock = await this.client.query(
      "SELECT pg_try_advisory_lock(hashtextextended('admission.journal', 0)) AS acquired",
    );
    assert(lock.rows[0].acquired, "Admission journal already in use");
    await this.client.query(
      `INSERT INTO admission.journal (position, entry)
       SELECT 0, $1 WHERE NOT EXISTS (SELECT FROM admission.journal)`,
      [JSON.stringify({ genesis })],
    );
    const result = await this.client.query(
      "SELECT entry FROM admission.journal WHERE position = 0",
    );
    assert.equal(
      result.rows[0]?.entry.genesis,
      genesis,
      "Journal genesis mismatch",
    );
  }

  async append(record: T) {
    await this.client.query(
      "INSERT INTO admission.journal (position, entry) VALUES ($1, $2)",
      [this.next, JSON.stringify(record)],
    );
    this.next++;
  }

  async *replay(): AsyncGenerator<T> {
    for (;;) {
      const { rows } = await this.client.query<{ position: string; entry: T }>(
        `SELECT position, entry FROM admission.journal
         WHERE position >= $1 ORDER BY position LIMIT 32`,
        [this.next],
      );
      for (const row of rows) {
        assert.equal(Number(row.position), this.next, "Non-contiguous journal");
        this.next++;
        yield row.entry;
      }
      if (rows.length < 32) return;
    }
  }

  close() {
    return this.client.end();
  }
}
