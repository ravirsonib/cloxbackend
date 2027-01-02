import { withPostgresAdvisoryLock } from './advisory-lock.util';

describe('QA-OPS-07 withPostgresAdvisoryLock', () => {
  it('executes callback and releases advisory lock when acquired', async () => {
    const queryRaw = jest
      .fn()
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([{ pg_advisory_unlock: true }]);
    const prisma = { isConnected: () => true, $queryRaw: queryRaw };
    const fn = jest.fn().mockResolvedValue('ok');

    const res = await withPostgresAdvisoryLock(prisma as never, 'clox:test:lock', fn);

    expect(res).toEqual({ acquired: true, result: 'ok' });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it('skips execution cleanly when another API pod already holds the lock', async () => {
    const queryRaw = jest.fn().mockResolvedValueOnce([{ locked: false }]);
    const prisma = { isConnected: () => true, $queryRaw: queryRaw };
    const fn = jest.fn().mockResolvedValue('should-not-run');

    const res = await withPostgresAdvisoryLock(prisma as never, 'clox:test:lock', fn);

    expect(res).toEqual({ acquired: false });
    expect(fn).not.toHaveBeenCalled();
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });
});
