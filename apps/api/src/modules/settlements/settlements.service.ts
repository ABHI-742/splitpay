import type { Prisma, PrismaClient, Settlement, SettlementStatus } from '@prisma/client';
import { HttpError } from '../../lib/http';
import { groupBalances } from '../balances/balances.service';

export interface SettlementRequest {
  groupId: string;
  fromUserId: string;
  toUserId: string;
  amountMinor: number;
  status: Extract<SettlementStatus, 'PENDING' | 'RECORDED_CASH'>;
  /** Written in the same transaction as the settlement (cash payments log their activity here). */
  activity?: { actorId: string; type: string };
}

/**
 * Creates a settlement only if the debt it pays is still outstanding.
 *
 * Checkouts that have not completed yet count as reserved: a debtor with an open $30 checkout has
 * nothing left to pay until that checkout is paid or expires. The check and the insert run inside one
 * transaction holding a per-group advisory lock, so concurrent requests are decided one at a time and
 * cannot together pay more than is owed.
 */
export async function createSettlement(prisma: PrismaClient, request: SettlementRequest): Promise<Settlement> {
  const { groupId, fromUserId, toUserId, amountMinor } = request;
  if (fromUserId === toUserId) throw new HttpError(422, 'You cannot settle with yourself');

  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`settlements:${groupId}`}))`;

    const balances = await groupBalances(tx, groupId);
    const from = balances.find((b) => b.userId === fromUserId);
    const to = balances.find((b) => b.userId === toUserId);
    if (!from || !to) throw new HttpError(404, 'Member not found');

    const pending = await pendingTotals(tx, groupId);
    const fromStillOwes = -from.amountMinor - (pending.sent.get(fromUserId) ?? 0);
    const toStillOwed = to.amountMinor - (pending.received.get(toUserId) ?? 0);
    if (from.amountMinor >= 0 || to.amountMinor <= 0) throw new HttpError(422, 'No debt between these members');
    if (amountMinor > Math.min(fromStillOwes, toStillOwed)) {
      throw new HttpError(422, 'Amount is more than is owed, counting checkouts still in progress');
    }

    const settlement = await tx.settlement.create({
      data: { groupId, fromUserId, toUserId, amountMinor, status: request.status },
    });
    if (request.activity) {
      await tx.activity.create({
        data: {
          groupId,
          actorId: request.activity.actorId,
          type: request.activity.type,
          payload: { settlementId: settlement.id, amountMinor },
        },
      });
    }
    return settlement;
  });
}

async function pendingTotals(tx: Prisma.TransactionClient, groupId: string) {
  const rows = await tx.settlement.findMany({
    where: { groupId, status: 'PENDING' },
    select: { fromUserId: true, toUserId: true, amountMinor: true },
  });
  const sent = new Map<string, number>();
  const received = new Map<string, number>();
  for (const r of rows) {
    sent.set(r.fromUserId, (sent.get(r.fromUserId) ?? 0) + r.amountMinor);
    received.set(r.toUserId, (received.get(r.toUserId) ?? 0) + r.amountMinor);
  }
  return { sent, received };
}
