import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import type { AppEnv } from '../../config/env.validation';

@Injectable()
export class StripeService {
  private readonly logger = new Logger(StripeService.name);
  private client: Stripe | null = null;

  constructor(private readonly config: ConfigService<AppEnv, true>) {}

  private isProduction(): boolean {
    return this.config.get('NODE_ENV', { infer: true }) === 'production';
  }

  isMockMode() {
    if (this.isProduction()) {
      return false;
    }
    const forced = this.config.get('STRIPE_MOCK', { infer: true });
    const key = this.config.get('STRIPE_SECRET_KEY', { infer: true });
    return Boolean(forced || !key);
  }

  private getClient(): Stripe {
    if (this.isMockMode()) {
      throw new Error('Stripe client unavailable in mock mode');
    }
    if (!this.client) {
      const key = this.config.get('STRIPE_SECRET_KEY', { infer: true });
      this.client = new Stripe(key!);
    }
    return this.client;
  }

  async createCustomer(params: {
    email: string;
    name: string;
    metadata?: Record<string, string>;
  }) {
    if (this.isMockMode()) {
      const id = `cus_mock_${params.email.replace(/[^a-z0-9]/gi, '').slice(0, 18)}`;
      this.logger.warn(`STRIPE_MOCK: created customer ${id}`);
      return { id, mock: true as const };
    }
    const customer = await this.getClient().customers.create({
      email: params.email,
      name: params.name,
      metadata: params.metadata,
    });
    return { id: customer.id, mock: false as const };
  }

  async createSetupIntent(customerId: string) {
    if (this.isMockMode()) {
      const id = `seti_mock_${Date.now()}`;
      this.logger.warn(`STRIPE_MOCK: setupIntent ${id}`);
      return {
        id,
        clientSecret: `${id}_secret_mock`,
        mock: true as const,
      };
    }
    const intent = await this.getClient().setupIntents.create({
      customer: customerId,
      // Stripe SDK 23+: `payment_method_types` → `allowed_payment_method_types`
      allowed_payment_method_types: ['card'],
      usage: 'off_session',
    });
    return {
      id: intent.id,
      clientSecret: intent.client_secret!,
      mock: false as const,
    };
  }

  async attachPaymentMethod(params: { customerId: string; paymentMethodId: string }) {
    if (this.isMockMode()) {
      const pm = params.paymentMethodId.startsWith('pm_')
        ? params.paymentMethodId
        : `pm_mock_${Date.now()}`;
      this.logger.warn(`STRIPE_MOCK: attach ${pm} to ${params.customerId}`);
      return { paymentMethodId: pm, mock: true as const };
    }
    const stripe = this.getClient();
    await stripe.paymentMethods.attach(params.paymentMethodId, {
      customer: params.customerId,
    });
    await stripe.customers.update(params.customerId, {
      invoice_settings: { default_payment_method: params.paymentMethodId },
    });
    return { paymentMethodId: params.paymentMethodId, mock: false as const };
  }

  /**
   * Stripe Connect Express-equivalent account via Accounts v2 (M4).
   * Separate charges + transfers need recipient (stripe_transfers);
   * merchant/card_payments kept for Express parity. Mock when no secret key.
   * @see https://docs.stripe.com/connect/accounts-v2/account-creation
   * @see docs/payments/stripe-payment-specification.md §6.2
   */
  async createConnectAccount(params: {
    email: string;
    businessName: string;
    metadata?: Record<string, string>;
  }) {
    if (this.isMockMode()) {
      const id = `acct_mock_${params.email.replace(/[^a-z0-9]/gi, '').slice(0, 16)}`;
      this.logger.warn(`STRIPE_MOCK: Connect account ${id}`);
      return { id, mock: true as const };
    }
    try {
      const account = await this.getClient().v2.core.accounts.create({
        contact_email: params.email,
        display_name: params.businessName,
        dashboard: 'express',
        identity: {
          country: 'au',
          entity_type: 'company',
          business_details: { registered_name: params.businessName },
        },
        defaults: {
          currency: 'aud',
          responsibilities: {
            // Express dashboard requires platform-liable fees + losses.
            fees_collector: 'application',
            losses_collector: 'application',
          },
        },
        configuration: {
          merchant: {
            capabilities: {
              card_payments: { requested: true },
            },
          },
          recipient: {
            capabilities: {
              stripe_balance: {
                stripe_transfers: { requested: true },
              },
            },
          },
        },
        metadata: params.metadata,
        include: [
          'configuration.merchant',
          'configuration.recipient',
          'identity',
          'defaults',
        ],
      });
      return { id: account.id, mock: false as const };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (/signed up for Connect|EnableConnect|enable_connect|dashboard\.stripe\.com\/connect/i.test(message)) {
        this.logger.error(
          'Stripe Connect is not enabled on this platform Stripe account. Enable Connect in the Stripe Dashboard (https://dashboard.stripe.com/connect) for the same mode as STRIPE_SECRET_KEY (test vs live).',
        );
        throw new Error(
          'Stripe Connect is not enabled on the platform account. An admin must enable Connect in the Stripe Dashboard (Connect → Get started), then retry payout setup.',
        );
      }
      if (/Accounts v1|feat_accounts_v1_support|\/v2\/core\/accounts/i.test(message)) {
        this.logger.error(
          `Stripe rejected Connect account creation (Accounts v1 policy / v2 required): ${message}`,
        );
        throw new Error(
          'Stripe Connect account setup failed. The platform must create connected accounts with Accounts v2. Retry after the API is updated, or ask an admin to check Stripe Connect settings.',
        );
      }
      throw error;
    }
  }

  async createAccountLink(params: {
    accountId: string;
    refreshUrl: string;
    returnUrl: string;
  }) {
    if (this.isMockMode()) {
      const url = `${params.returnUrl}${params.returnUrl.includes('?') ? '&' : '?'}connect=mock&account=${params.accountId}`;
      this.logger.warn(`STRIPE_MOCK: AccountLink ${url}`);
      return { url, mock: true as const };
    }
    // Accounts created via v2 need Account Links v2 (hosted onboarding).
    // Do not send `configurations` here — current Stripe API rejects it as unknown;
    // configs already requested on account create are used for the link.
    const link = await this.getClient().v2.core.accountLinks.create({
      account: params.accountId,
      use_case: {
        type: 'account_onboarding',
        account_onboarding: {
          refresh_url: params.refreshUrl,
          return_url: params.returnUrl,
          collection_options: {
            fields: 'eventually_due',
          },
        },
      },
    });
    return { url: link.url, mock: false as const };
  }

  async retrieveConnectAccount(accountId: string) {
    if (this.isMockMode()) {
      return {
        id: accountId,
        payoutsEnabled: true,
        chargesEnabled: true,
        mock: true as const,
      };
    }
    // Prefer Accounts v2 capability status (recipient transfers / merchant payouts).
    try {
      const account = await this.getClient().v2.core.accounts.retrieve(accountId, {
        include: ['configuration.recipient', 'configuration.merchant'],
      });
      const transfersStatus =
        account.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers
          ?.status;
      const payoutsStatus =
        account.configuration?.merchant?.capabilities?.stripe_balance?.payouts?.status;
      const cardStatus =
        account.configuration?.merchant?.capabilities?.card_payments?.status;
      // Ready to receive platform Transfers (Model A) once stripe_transfers is active.
      const payoutsEnabled =
        transfersStatus === 'active' || payoutsStatus === 'active';
      const chargesEnabled = cardStatus === 'active';
      return {
        id: account.id,
        payoutsEnabled,
        chargesEnabled,
        mock: false as const,
      };
    } catch (error: unknown) {
      this.logger.warn(
        `Accounts v2 retrieve failed for ${accountId}; falling back to Accounts v1 retrieve: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      const account = await this.getClient().accounts.retrieve(accountId);
      return {
        id: account.id,
        payoutsEnabled: Boolean(account.payouts_enabled),
        chargesEnabled: Boolean(account.charges_enabled),
        mock: false as const,
      };
    }
  }

  /**
   * Read-only masked payout bank summary for a carrier's Connected Account.
   * Never returns raw credentials — only bank name, masked last4, routing/BSB, and status.
   */
  async getConnectPayoutSummary(accountId: string): Promise<{
    id: string;
    payoutsEnabled: boolean;
    chargesEnabled: boolean;
    requirementsDue: boolean;
    bankAccount: {
      bankName: string | null;
      last4: string | null;
      routingNumber: string | null;
      currency: string;
    } | null;
    mock: boolean;
  }> {
    if (this.isMockMode() || accountId.startsWith('acct_mock_')) {
      return {
        id: accountId,
        payoutsEnabled: true,
        chargesEnabled: true,
        requirementsDue: false,
        bankAccount: {
          bankName: 'Practice Bank (AU)',
          last4: '0000',
          routingNumber: '000-000',
          currency: 'aud',
        },
        mock: true,
      };
    }

    const status = await this.retrieveConnectAccount(accountId);
    let requirementsDue = !status.payoutsEnabled;
    let bankAccount: {
      bankName: string | null;
      last4: string | null;
      routingNumber: string | null;
      currency: string;
    } | null = null;

    try {
      const v1Account = await this.getClient().accounts.retrieve(accountId);
      const currentlyDue = v1Account.requirements?.currently_due ?? [];
      const pastDue = v1Account.requirements?.past_due ?? [];
      requirementsDue = currentlyDue.length > 0 || pastDue.length > 0;

      const externalAccounts = v1Account.external_accounts?.data ?? [];
      const bankAccounts = externalAccounts.filter(
        (ea): ea is Stripe.BankAccount => ea.object === 'bank_account',
      );
      const primaryBank =
        bankAccounts.find((b) => b.default_for_currency) ?? bankAccounts[0] ?? null;
      if (primaryBank) {
        bankAccount = {
          bankName: primaryBank.bank_name ?? null,
          last4: primaryBank.last4 ?? null,
          routingNumber: primaryBank.routing_number ?? null,
          currency: (primaryBank.currency ?? 'aud').toLowerCase(),
        };
      }
    } catch (error: unknown) {
      this.logger.warn(
        `Could not read external bank summary for ${accountId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    return {
      id: status.id,
      payoutsEnabled: status.payoutsEnabled,
      chargesEnabled: status.chargesEnabled,
      requirementsDue,
      bankAccount,
      mock: false,
    };
  }

  /**
   * Single-use Stripe URL allowing an existing carrier Connected Account to
   * view/change their payout bank account or resolve outstanding requirements.
   *
   * - Active accounts: Stripe Express Dashboard login link (falls back to
   *   Accounts v2 `account_update`, then `account_onboarding`).
   * - Incomplete/paused accounts: Accounts v2 `account_onboarding` link.
   */
  async createConnectManageLink(params: {
    accountId: string;
    payoutsEnabled: boolean;
    refreshUrl: string;
    returnUrl: string;
  }): Promise<{
    url: string;
    kind: 'dashboard' | 'account_update' | 'account_onboarding';
    mock: boolean;
  }> {
    if (this.isMockMode() || params.accountId.startsWith('acct_mock_')) {
      const sep = params.returnUrl.includes('?') ? '&' : '?';
      const url = `${params.returnUrl}${sep}connect=manage_mock&account=${params.accountId}`;
      this.logger.warn(`STRIPE_MOCK: ConnectManageLink ${url}`);
      return { url, kind: 'dashboard', mock: true };
    }

    if (params.payoutsEnabled) {
      try {
        const loginLink = await this.getClient().accounts.createLoginLink(params.accountId);
        return { url: loginLink.url, kind: 'dashboard', mock: false };
      } catch (error: unknown) {
        this.logger.warn(
          `Express loginLink unavailable for ${params.accountId}; falling back to v2 account_update link: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }

      try {
        const updateLink = await this.getClient().v2.core.accountLinks.create({
          account: params.accountId,
          use_case: {
            type: 'account_update',
            account_update: {
              refresh_url: params.refreshUrl,
              return_url: params.returnUrl,
              collection_options: {
                fields: 'eventually_due',
              },
            },
          },
        });
        return { url: updateLink.url, kind: 'account_update', mock: false };
      } catch (error: unknown) {
        this.logger.warn(
          `v2 account_update link failed for ${params.accountId}; falling back to account_onboarding: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    const onboardingLink = await this.createAccountLink({
      accountId: params.accountId,
      refreshUrl: params.refreshUrl,
      returnUrl: params.returnUrl,
    });
    return { url: onboardingLink.url, kind: 'account_onboarding', mock: false };
  }

  publishableKey() {
    return this.config.get('STRIPE_PUBLISHABLE_KEY', { infer: true }) ?? null;
  }

  /**
   * Model A fare / surcharge charge on platform (Connect transfer later for payout).
   * - `confirmOffSession: true` (default): silent charge when PM provided (surcharges).
   * - `confirmOffSession: false`: unconfirmed PI for client Payment Element
   *   (accept & pay — show saved/default card or collect a new one).
   * Mock: off-session path returns succeeded; on-session returns requires_payment_method.
   */
  async createPaymentIntent(params: {
    amountCents: number;
    currency?: string;
    customerId: string;
    paymentMethodId?: string | null;
    /** When false, never confirm server-side — caller completes via Stripe.js. Default true. */
    confirmOffSession?: boolean;
    idempotencyKey: string;
    metadata: Record<string, string>;
  }) {
    const currency = params.currency ?? 'aud';
    const confirmOffSession = params.confirmOffSession !== false;
    if (this.isMockMode()) {
      const id = `pi_mock_${params.idempotencyKey.replace(/[^a-z0-9]/gi, '').slice(-20)}_${Date.now()}`;
      this.logger.warn(`STRIPE_MOCK: PaymentIntent ${id} amount=${params.amountCents}`);
      if (!confirmOffSession) {
        return {
          id,
          clientSecret: `${id}_secret_mock`,
          status: 'requires_payment_method' as const,
          mock: true as const,
        };
      }
      return {
        id,
        clientSecret: `${id}_secret_mock`,
        status: 'succeeded' as const,
        mock: true as const,
      };
    }

    const stripe = this.getClient();
    const createParams: Stripe.PaymentIntentCreateParams = {
      amount: params.amountCents,
      currency,
      customer: params.customerId,
      metadata: params.metadata,
      automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
    };
    if (confirmOffSession && params.paymentMethodId) {
      createParams.payment_method = params.paymentMethodId;
      createParams.confirm = true;
      createParams.off_session = true;
    } else {
      // On-session accept (or no PM): Payment Element shows customer's saved cards + new card.
      createParams.setup_future_usage = 'off_session';
    }

    let intent: Stripe.PaymentIntent;
    try {
      intent = await stripe.paymentIntents.create(createParams, {
        idempotencyKey: params.idempotencyKey,
      });
    } catch (err: unknown) {
      const errPi =
        (
          err as {
            payment_intent?: Stripe.PaymentIntent;
            raw?: { payment_intent?: Stripe.PaymentIntent };
          }
        )?.payment_intent ??
        (err as { raw?: { payment_intent?: Stripe.PaymentIntent } })?.raw?.payment_intent;
      if (errPi?.id && errPi.client_secret && errPi.status) {
        intent = errPi;
      } else {
        throw err;
      }
    }

    return {
      id: intent.id,
      clientSecret: intent.client_secret,
      status: intent.status as
        | 'requires_payment_method'
        | 'requires_confirmation'
        | 'requires_action'
        | 'processing'
        | 'requires_capture'
        | 'canceled'
        | 'succeeded',
      mock: false as const,
    };
  }

  /**
   * Create a Stripe CustomerSession for Payment Element so saved cards on the
   * customer (e.g. added in Account & Sessions) are shown alongside "Add new card".
   * Best-effort: returns null in mock mode or on error so checkout never blocks.
   */
  async createCustomerSessionForPaymentElement(
    customerId: string | null | undefined,
  ): Promise<string | null> {
    if (!customerId || this.isMockMode() || customerId.startsWith('cus_mock_')) {
      return null;
    }
    try {
      const session = await this.getClient().customerSessions.create({
        customer: customerId,
        components: {
          payment_element: {
            enabled: true,
            features: {
              payment_method_redisplay: 'enabled',
              payment_method_allow_redisplay_filters: ['always', 'limited', 'unspecified'],
              payment_method_save: 'enabled',
              payment_method_save_usage: 'off_session',
            },
          },
        },
      });
      return session.client_secret ?? null;
    } catch (err) {
      this.logger.warn(
        `Failed to create Stripe CustomerSession for ${customerId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  constructWebhookEvent(rawBody: Buffer, signature: string) {
    if (this.isMockMode()) {
      throw new Error('Webhook construct not used in mock mode');
    }
    const secret = this.config.get('STRIPE_WEBHOOK_SECRET', { infer: true });
    if (!secret) {
      throw new Error('STRIPE_WEBHOOK_SECRET not configured');
    }
    return this.getClient().webhooks.constructEvent(rawBody, signature, secret);
  }

  /** Retrieve client_secret for SCA recovery on idempotent accept replay. */
  async retrievePaymentIntentClientSecret(paymentIntentId: string): Promise<string | null> {
    if (this.isMockMode() || (!this.isProduction() && paymentIntentId.startsWith('pi_mock_'))) {
      return `${paymentIntentId}_secret_mock`;
    }
    const intent = await this.getClient().paymentIntents.retrieve(paymentIntentId);
    return intent.client_secret;
  }

  /** Status for stuck-PI recovery (canceled / failed confirms). */
  async retrievePaymentIntentStatus(paymentIntentId: string): Promise<string | null> {
    if (this.isMockMode() || (!this.isProduction() && paymentIntentId.startsWith('pi_mock_'))) {
      return 'succeeded';
    }
    const intent = await this.getClient().paymentIntents.retrieve(paymentIntentId);
    return intent.status;
  }

  /** Payment method id used on a succeeded PaymentIntent (for saving as company default). */
  async retrievePaymentIntentPaymentMethod(paymentIntentId: string): Promise<string | null> {
    if (this.isMockMode() || (!this.isProduction() && paymentIntentId.startsWith('pi_mock_'))) {
      return 'pm_mock_default';
    }
    const intent = await this.getClient().paymentIntents.retrieve(paymentIntentId);
    if (!intent.payment_method) return null;
    return typeof intent.payment_method === 'string'
      ? intent.payment_method
      : intent.payment_method.id;
  }

  /** Safe card summary for sender Account UI (never returns full PAN). */
  async retrievePaymentMethodSummary(paymentMethodId: string): Promise<{
    id: string;
    brand: string | null;
    last4: string | null;
    expMonth: number | null;
    expYear: number | null;
    mock: boolean;
  } | null> {
    if (this.isMockMode() || (!this.isProduction() && paymentMethodId.startsWith('pm_mock_'))) {
      return {
        id: paymentMethodId || 'pm_mock_default',
        brand: 'visa',
        last4: '4242',
        expMonth: 12,
        expYear: 2030,
        mock: true,
      };
    }
    try {
      const pm = await this.getClient().paymentMethods.retrieve(paymentMethodId);
      if (pm.type !== 'card' || !pm.card) {
        return {
          id: pm.id,
          brand: pm.type ?? null,
          last4: null,
          expMonth: null,
          expYear: null,
          mock: false,
        };
      }
      return {
        id: pm.id,
        brand: pm.card.brand ?? null,
        last4: pm.card.last4 ?? null,
        expMonth: pm.card.exp_month ?? null,
        expYear: pm.card.exp_year ?? null,
        mock: false,
      };
    } catch (err) {
      this.logger.warn(
        `retrievePaymentMethodSummary ${paymentMethodId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }

  /** Best-effort cancel so waived/failed accepts do not leave live Stripe intents. */
  async cancelPaymentIntent(paymentIntentId: string): Promise<void> {
    if (this.isMockMode() || paymentIntentId.startsWith('pi_mock_')) {
      this.logger.warn(`STRIPE_MOCK: cancel ${paymentIntentId}`);
      return;
    }
    try {
      await this.getClient().paymentIntents.cancel(paymentIntentId);
    } catch (err) {
      this.logger.warn(
        `cancelPaymentIntent ${paymentIntentId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Separate charges + transfers (G0-10): move carrier share from platform balance
   * to Express connected account.
   */
  async createTransfer(params: {
    amountCents: number;
    destinationAccountId: string;
    idempotencyKey: string;
    transferGroup?: string;
    metadata?: Record<string, string>;
    currency?: string;
  }) {
    const currency = params.currency ?? 'aud';
    if (this.isMockMode()) {
      const id = `tr_mock_${params.idempotencyKey.replace(/[^a-z0-9]/gi, '').slice(-20)}`;
      this.logger.warn(
        `STRIPE_MOCK: Transfer ${id} amount=${params.amountCents} → ${params.destinationAccountId}`,
      );
      return { id, status: 'paid' as const, mock: true as const };
    }
    const transfer = await this.getClient().transfers.create(
      {
        amount: params.amountCents,
        currency,
        destination: params.destinationAccountId,
        transfer_group: params.transferGroup,
        metadata: params.metadata,
      },
      { idempotencyKey: params.idempotencyKey },
    );
    return {
      id: transfer.id,
      status: (transfer.reversed ? 'reversed' : 'paid') as 'paid' | 'reversed',
      mock: false as const,
    };
  }

  /** Reverse a Connect Transfer (marketplace release / reassignment). */
  async createTransferReversal(params: {
    transferId: string;
    amountCents?: number;
    idempotencyKey: string;
    metadata?: Record<string, string>;
  }) {
    if (this.isMockMode() || params.transferId.startsWith('tr_mock_')) {
      const id = `trr_mock_${params.idempotencyKey.replace(/[^a-z0-9]/gi, '').slice(-18)}`;
      this.logger.warn(
        `STRIPE_MOCK: TransferReversal ${id} of ${params.transferId}`,
      );
      return { id, status: 'succeeded' as const, mock: true as const };
    }
    const reversal = await this.getClient().transfers.createReversal(
      params.transferId,
      {
        amount: params.amountCents,
        metadata: params.metadata,
      },
      { idempotencyKey: params.idempotencyKey },
    );
    return {
      id: reversal.id,
      status: 'succeeded' as const,
      mock: false as const,
    };
  }

  /** Full refund path (cancel / ACL). Mock when no secret key. */
  async createRefundStub(params: {
    paymentIntentId: string;
    amountCents?: number;
    idempotencyKey: string;
  }) {
    if (this.isMockMode()) {
      const id = `re_mock_${Date.now()}`;
      this.logger.warn(`STRIPE_MOCK: refund stub ${id} for ${params.paymentIntentId}`);
      return { id, status: 'succeeded' as const, mock: true as const };
    }
    const refund = await this.getClient().refunds.create(
      {
        payment_intent: params.paymentIntentId,
        amount: params.amountCents,
      },
      { idempotencyKey: params.idempotencyKey },
    );
    return { id: refund.id, status: refund.status ?? 'pending', mock: false as const };
  }

  /**
   * Read-only Stripe API cross-check for daily financial reconciliation (QA-FIN-12).
   * Returns mock indicator in dev/test; fetches live PaymentIntents, Transfers, Refunds & Disputes in live mode.
   */
  async listReconciliationWindow(params: { from: Date; to: Date; limit?: number }): Promise<{
    mode: 'mock' | 'live';
    paymentIntents: Array<{ id: string; amount: number; status: string; created: number }>;
    transfers: Array<{ id: string; amount: number; reversed: boolean; created: number }>;
    refunds: Array<{ id: string; amount: number; status: string | null; paymentIntentId: string | null; created: number }>;
    disputes: Array<{ id: string; amount: number; status: string; paymentIntentId: string | null; created: number }>;
  }> {
    if (this.isMockMode()) {
      return {
        mode: 'mock',
        paymentIntents: [],
        transfers: [],
        refunds: [],
        disputes: [],
      };
    }

    const client = this.getClient();
    const gte = Math.floor(params.from.getTime() / 1000);
    const lte = Math.floor(params.to.getTime() / 1000);
    const limit = Math.min(Math.max(params.limit ?? 100, 1), 100);

    const [pis, transfers, refunds, disputes] = await Promise.all([
      client.paymentIntents.list({ created: { gte, lte }, limit }),
      client.transfers.list({ created: { gte, lte }, limit }),
      client.refunds.list({ created: { gte, lte }, limit }),
      client.disputes.list({ created: { gte, lte }, limit }),
    ]);

    return {
      mode: 'live',
      paymentIntents: pis.data.map((p) => ({
        id: p.id,
        amount: p.amount_received || p.amount,
        status: p.status,
        created: p.created,
      })),
      transfers: transfers.data.map((t) => ({
        id: t.id,
        amount: t.amount,
        reversed: Boolean(t.reversed),
        created: t.created,
      })),
      refunds: refunds.data.map((r) => ({
        id: r.id,
        amount: r.amount,
        status: r.status ?? null,
        paymentIntentId: typeof r.payment_intent === 'string' ? r.payment_intent : (r.payment_intent?.id ?? null),
        created: r.created,
      })),
      disputes: disputes.data.map((d) => ({
        id: d.id,
        amount: d.amount,
        status: d.status,
        paymentIntentId: typeof d.payment_intent === 'string' ? d.payment_intent : (d.payment_intent?.id ?? null),
        created: d.created,
      })),
    };
  }
}
