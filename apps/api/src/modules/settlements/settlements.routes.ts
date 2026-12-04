import express, { Router } from 'express';
import { z } from 'zod';
import type { Deps } from '../../deps';
import { simplifyDebts } from '../../domain/debtSimplifier';
import { asyncHandler, HttpError, parse } from '../../lib/http';
import { currentUserId } from '../auth/auth.routes';
import { groupBalances } from '../balances/balances.service';
import { requireMember } from '../groups/membership';
import { createSettlement } from './settlements.service';

const CheckoutSchema = z.object({ toUserId: z.string(), amountMinor: z.number().int().positive() }).strict();
const CashSchema = z.object({ fromUserId: z.string(), amountMinor: z.number().int().positive() }).strict();

/** Settle-up flow: docs/diagrams/sequence-settle-up.md and state-settlement.md */
export function settlementsRouter(deps: Deps): Router {
  const router = Router({ mergeParams: true });
  const { prisma, events, payments, config } = deps;

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      const { groupId } = req.params;
      await requireMember(prisma, groupId, currentUserId(req));
      const [settlements, balances] = await Promise.all([
        prisma.settlement.findMany({ where: { groupId }, orderBy: { createdAt: 'desc' }, take: 50 }),
        groupBalances(prisma, groupId),
      ]);
      res.json({ settlements, suggested: simplifyDebts(balances) });
    }),
  );

  router.post(
    '/checkout',
    asyncHandler(async (req, res) => {
      const userId = currentUserId(req);
      const { groupId } = req.params;
      const { group } = await requireMember(prisma, groupId, userId);
      const input = parse(CheckoutSchema, req.body);
      const settlement = await createSettlement(prisma, {
        groupId,
        fromUserId: userId,
        toUserId: input.toUserId,
        amountMinor: input.amountMinor,
        status: 'PENDING',
      });

      // The Stripe call happens after the transaction commits, so no lock is held during network I/O.
      const recipient = await prisma.user.findUniqueOrThrow({ where: { id: input.toUserId } });
      let checkout;
      try {
        checkout = await payments.createCheckout({
          settlementId: settlement.id,
          amountMinor: settlement.amountMinor,
          currency: group.currency,
          description: `SplitPay: ${group.name} – pay ${recipient.name}`,
          successUrl: `${config.WEB_ORIGIN}/groups/${groupId}?settlement=${settlement.id}&status=success`,
          cancelUrl: `${config.WEB_ORIGIN}/groups/${groupId}?settlement=${settlement.id}&status=cancelled`,
        });
      } catch (err) {
        // Release the reserved amount, otherwise a failed Stripe call would block the debt forever.
        await prisma.settlement.update({ where: { id: settlement.id }, data: { status: 'FAILED' } });
        console.error('Stripe checkout creation failed', err);
        throw new HttpError(502, 'The payment provider is unavailable; nothing was charged');
      }
      await prisma.settlement.update({ where: { id: settlement.id }, data: { stripeSessionId: checkout.sessionId } });
      res.status(201).json({ settlementId: settlement.id, checkoutUrl: checkout.url });
    }),
  );

  router.post(
    '/cash',
    asyncHandler(async (req, res) => {
      // Recorded by the person who received the cash, so a debtor can't mark their own debt paid.
      const userId = currentUserId(req);
      const { groupId } = req.params;
      await requireMember(prisma, groupId, userId);
      const input = parse(CashSchema, req.body);
      const settlement = await createSettlement(prisma, {
        groupId,
        fromUserId: input.fromUserId,
        toUserId: userId,
        amountMinor: input.amountMinor,
        status: 'RECORDED_CASH',
        activity: { actorId: userId, type: 'settlement.cash' },
      });
      await events.publish({ type: 'settlement.updated', groupId, settlementId: settlement.id, status: settlement.status });
      res.status(201).json(settlement);
    }),
  );

  return router;
}

/** Stripe webhook. Mounted with a raw body parser before express.json() (signature needs raw bytes). */
export function stripeWebhookRouter(deps: Deps): Router {
  const router = Router();
  const { prisma, events, payments } = deps;

  router.post(
    '/',
    express.raw({ type: 'application/json' }),
    asyncHandler(async (req, res) => {
      const signature = req.header('stripe-signature');
      if (!signature) throw new HttpError(400, 'Missing signature');
      let event;
      try {
        event = payments.parseWebhook(req.body as Buffer, signature);
      } catch {
        throw new HttpError(400, 'Invalid signature');
      }
      if (event.type === 'ignored') {
        res.json({ received: true });
        return;
      }
      if (event.type === 'refunded') {
        res.json(await applyRefund(deps, event.paymentIntentId, event.amountRefundedMinor));
        return;
      }

      const settlement = await prisma.settlement.findUnique({ where: { id: event.settlementId } });
      if (!settlement || settlement.stripeEventId === event.id || settlement.status !== 'PENDING') {
        res.json({ received: true, duplicate: true });
        return;
      }
      const status = event.type === 'checkout.completed' ? 'PAID' : 'EXPIRED';
      // The status condition makes concurrent deliveries of the same event safe, and the activity row
      // commits with the status change, so a crash between them cannot lose it.
      const changed = await prisma.$transaction(async (tx) => {
        const updated = await tx.settlement.updateMany({
          where: { id: settlement.id, status: 'PENDING' },
          data: {
            status,
            stripeEventId: event.id,
            ...(event.type === 'checkout.completed' ? { stripePaymentIntentId: event.paymentIntentId } : {}),
          },
        });
        if (updated.count !== 1) return false;
        await tx.activity.create({
          data: {
            groupId: settlement.groupId,
            actorId: settlement.fromUserId,
            type: status === 'PAID' ? 'settlement.paid' : 'settlement.expired',
            payload: { settlementId: settlement.id, amountMinor: settlement.amountMinor },
          },
        });
        return true;
      });
      if (changed) {
        await events.publish({ type: 'settlement.updated', groupId: settlement.groupId, settlementId: settlement.id, status });
      }
      res.json({ received: true });
    }),
  );

  return router;
}

/**
 * Applies a refund to the settlement paid by this payment intent. Stripe reports the charge's running
 * refund total, so the update only ever raises refundedMinor: a retried or out-of-order delivery of an
 * older refund event changes nothing, and no refund is counted twice. The unrefunded part keeps
 * counting in balances, so a full refund reopens the debt and a partial one reopens that part.
 */
async function applyRefund(deps: Deps, paymentIntentId: string, amountRefundedMinor: number) {
  const { prisma, events } = deps;
  const settlement = await prisma.settlement.findUnique({ where: { stripePaymentIntentId: paymentIntentId } });
  if (!settlement) return { received: true, unknownPayment: true };

  const refundedMinor = Math.min(amountRefundedMinor, settlement.amountMinor);
  const status = refundedMinor === settlement.amountMinor ? 'REFUNDED' : 'PAID';
  const changed = await prisma.$transaction(async (tx) => {
    const updated = await tx.settlement.updateMany({
      where: { id: settlement.id, status: { in: ['PAID', 'REFUNDED'] }, refundedMinor: { lt: refundedMinor } },
      data: { refundedMinor, status },
    });
    if (updated.count !== 1) return false;
    await tx.activity.create({
      data: {
        groupId: settlement.groupId,
        actorId: settlement.toUserId,
        type: 'settlement.refunded',
        payload: { settlementId: settlement.id, refundedMinor, amountMinor: settlement.amountMinor },
      },
    });
    return true;
  });
  if (!changed) return { received: true, duplicate: true };
  await events.publish({ type: 'settlement.updated', groupId: settlement.groupId, settlementId: settlement.id, status });
  return { received: true };
}
