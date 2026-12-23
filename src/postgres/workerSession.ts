import type { Client } from 'pg';
import type { PostgresRun } from './run.js';
import { openRunClient } from './session.js';

/**
 * The one connection a worker creates and drops its leases over.
 *
 * Open only while something holds it, so an idle worker costs the server
 * nothing. Work is queued because a `pg` client runs one query at a time, and a
 * lease takes several that must not be interleaved with another's.
 */
export class WorkerSession {
  #client: Client | undefined;
  #holders = 0;
  #queue: Promise<unknown> = Promise.resolve();
  readonly #run: PostgresRun;

  constructor(run: PostgresRun) {
    this.#run = run;
  }

  hold(): void {
    this.#holders += 1;
  }

  /** Lets go, closing the connection if nothing else is using it. */
  async letGo(): Promise<void> {
    this.#holders -= 1;

    await this.#enqueue(async () => {
      if (this.#holders === 0) {
        const client = this.#client;

        this.#client = undefined;
        await client?.end();
      }
    });
  }

  async use<Result>(work: (client: Client) => Promise<Result>): Promise<Result> {
    return await this.#enqueue(async () => {
      this.#client ??= await this.#open();

      return await work(this.#client);
    });
  }

  async #open(): Promise<Client> {
    const client = await openRunClient(this.#run);

    // A connection the server closed is replaced on the next use.
    client.once('end', () => {
      if (this.#client === client) {
        this.#client = undefined;
      }
    });

    return client;
  }

  async #enqueue<Result>(work: () => Promise<Result>): Promise<Result> {
    const result = this.#queue.then(work);

    this.#queue = result.catch(() => undefined);

    return await result;
  }
}

const sessions = new Map<string, WorkerSession>();

export function getWorkerSession(run: PostgresRun): WorkerSession {
  let session = sessions.get(run.id);

  if (!session) {
    session = new WorkerSession(run);
    sessions.set(run.id, session);
  }

  return session;
}
