import Stripe from 'stripe';

export interface CheckoutRequest {
  settlementId: string;
  amountMinor: number;
  currency: string;
  description: string;
  successUrl: string;
  cancelUrl: string;
}

export type PaymentEvent =
  | { id: string; type: 'checkout.completed'; settlementId: string; sessionId: string; paymentIntentId: string | null }
  | { id: string; type: 'checkout.expired'; settlementId: string; sessionId: string }
  | { id: string; type: 'refunded'; paymentIntentId: string; amountRefundedMinor: number }
  | { id: string; type: 'ignored' };

export interface PaymentGateway {
  createCheckout(request: CheckoutRequest): Promise<{ sessionId: string; url: string }>;
  /** Verifies the webhook signature and normalises the event. Throws on a bad signature. */
  parseWebhook(rawBody: Buffer, signature: string): PaymentEvent;
}

export class StripeGateway implements PaymentGateway {
  private readonly stripe: Stripe;

  constructor(
    secretKey: string,
    private readonly webhookSecret: string,
  ) {
    this.stripe = new Stripe(secretKey);
  }

  async createCheckout(request: CheckoutRequest): Promise<{ sessionId: string; url: string }> {
    const session = await this.stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: request.currency.toLowerCase(),
            unit_amount: request.amountMinor,
            product_data: { name: request.description },
          },
        },
      ],
      client_reference_id: request.settlementId,
      metadata: { settlementId: request.settlementId },
      success_url: request.successUrl,
      cancel_url: request.cancelUrl,
      // Stripe's minimum. An abandoned checkout expires (and frees the reserved amount) in 30 minutes
      // instead of the default 24 hours.
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
    });
    return { sessionId: session.id, url: session.url ?? request.cancelUrl };
  }

  parseWebhook(rawBody: Buffer, signature: string): PaymentEvent {
    const event = this.stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.expired') {
      const session = event.data.object;
      const settlementId = session.metadata?.settlementId;
      if (settlementId) {
        if (event.type === 'checkout.session.expired') {
          return { id: event.id, type: 'checkout.expired', settlementId, sessionId: session.id };
        }
        const intent = session.payment_intent;
        return {
          id: event.id,
          type: 'checkout.completed',
          settlementId,
          sessionId: session.id,
          paymentIntentId: typeof intent === 'string' ? intent : (intent?.id ?? null),
        };
      }
    }
    if (event.type === 'charge.refunded') {
      const charge = event.data.object;
      const intent = charge.payment_intent;
      const paymentIntentId = typeof intent === 'string' ? intent : intent?.id;
      if (paymentIntentId) {
        // amount_refunded is the running total for the charge, not this refund's amount.
        return { id: event.id, type: 'refunded', paymentIntentId, amountRefundedMinor: charge.amount_refunded };
      }
    }
    return { id: event.id, type: 'ignored' };
  }
}
