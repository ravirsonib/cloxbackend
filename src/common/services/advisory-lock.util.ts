import type { PrismaService } from '../../prisma/prisma.service';

/**
 * Shared PostgreSQL session-level advisory lock choke-point for background watchdogs (QA-OPS-07).
 * Prevents duplicate concurrent runs when >=2 API pods run behind a load balancer,
 * requiring zero external Redis/queue dependencies.
 */
export async function withPostgresAdvisoryLock<T>(
  prisma: PrismaService | undefined,
  lockKey: string,
  fn: () => Promise<T>,
): Promise<{ acquired: boolean; result?: T }> {
  const canQueryRaw =
    Boolean(prisma) &&
    typeof prisma?.isConnected === 'function' &&
    prisma.isConnected() &&
    typeof prisma.$queryRaw === 'function';

  if (!canQueryRaw) {
    return { acquired: true, result: await fn() };
  }

  const rows = await prisma!.$queryRaw<Array<{ locked: boolean }>>`
    SELECT pg_try_advisory_lock(hashtext(${lockKey})) AS locked
  `;
  const locked = Boolean(rows?.[0]?.locked);
  if (!locked) {
    return { acquired: false };
  }

  try {
    const result = await fn();
    return { acquired: true, result };
  } finally {
    await prisma!.$queryRaw`SELECT pg_advisory_unlock(hashtext(${lockKey}))`.catch(
      () => undefined,
    );
  }
}
