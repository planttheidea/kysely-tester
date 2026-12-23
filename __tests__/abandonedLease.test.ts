import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { dirname } from 'node:path';
import { sql } from 'kysely';
import { onTestFinished, vi } from 'vitest';
import { createPglitePool } from '../src/pglite/broker.js';
import { connectPooledPglite, createPooledPglite, POOL_SOCKET_VARIABLE } from '../src/pglite/client.js';
import type { PglitePool, PglitePoolConfig } from '../src/pglite/internalTypes.js';
import { sendFrame } from '../src/pglite/protocol.js';
import type { AnyKysely } from '../src/types.js';
import { seededPoolConfig } from './__helpers__/pgliteSeededPool.js';

const SERVE_TIMEOUT = 5000;

// One instance each, so a lease that is never handed back leaves nothing for
// the next one. A pool per test keeps one failure from hanging the other.
let pool: PglitePool;

beforeEach(async () => {
  pool = await createPglitePool(seededPoolConfig as unknown as PglitePoolConfig);
  vi.stubEnv(POOL_SOCKET_VARIABLE, pool.socketPath);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await pool.stop();
  await rm(dirname(pool.socketPath), { force: true, recursive: true });
});

/**
 * Waits until the pool has read whatever was sent before this. It shares this
 * event loop, so a few round trips are enough without guessing at a delay.
 */
async function settle(holder: AnyKysely): Promise<void> {
  for (let trip = 0; trip < 5; trip += 1) {
    await sql`select 1`.execute(holder);
  }
}

async function expectNextLeaseToBeServed(): Promise<void> {
  const db = createPooledPglite();
  let timer: NodeJS.Timeout | undefined;

  onTestFinished(() => {
    clearTimeout(timer);
  });

  const outcome = await Promise.race([
    connectPooledPglite(db).then(() => 'served'),
    new Promise<string>((resolve) => {
      timer = setTimeout(() => {
        resolve('never served');
      }, SERVE_TIMEOUT);
    }),
  ]);

  expect(outcome).toBe('served');
  await db.destroy();
}

describe('a lease given up while it was still queued', () => {
  test('goes back to the pool when its database is destroyed', async () => {
    const holder = createPooledPglite();
    const queued = createPooledPglite();

    await connectPooledPglite(holder);

    const ready = connectPooledPglite(queued);

    await settle(holder);

    const destroyed = queued.destroy();

    await holder.destroy();
    await Promise.all([ready, destroyed]);
    await expectNextLeaseToBeServed();
  });

  test('goes back to the pool when its worker is gone', async () => {
    const holder = createPooledPglite();

    await connectPooledPglite(holder);

    // A bare socket, because a killed worker closes it without any goodbye.
    const socket = connect(pool.socketPath);

    await once(socket, 'connect');
    sendFrame(socket, { id: 0, op: 'acquire', state: undefined });
    await settle(holder);
    socket.destroy();
    await settle(holder);

    await holder.destroy();
    await expectNextLeaseToBeServed();
  });
});
