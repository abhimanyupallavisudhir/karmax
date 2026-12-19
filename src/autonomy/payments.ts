import { getDomain } from 'tldts';
import { participantAuthorization } from '../platform/agent-authority.js';
import { MAIN_AGENT, participantLabel, taskAgentKeys } from '../domain/participants.js';
import { allows, attenuate } from '../platform/capabilities.js';
import { PermissionRequests } from '../platform/permission-requests.js';
import { delegatedFromParent } from '../platform/delegation.js';
import * as __asyncCollections from '../util/async-collections.js';
import { Store } from '../store/db.js';
import { newId } from '../util/id.js';
import crypto from 'node:crypto';
import { formatMinorUnits, minorUnitDigits } from '../util/currency.js';
import type { CredentialBroker } from './broker.js';
import { INSTALLATION_SCOPE, organizationScope, userScope, type VaultScope } from './vault-keys.js';
import { BRAND } from '../domain/brand.js';
import { inResolutionOrder, normalizeSharing, possessive, resolutionTier, sharingAllows, sharingAlwaysFor, sharingShows,
  type OwnerView, type PersonalSharing, type ResolutionTier } from '../domain/personal-items.js';
import { ownerOnlyText, personalAvatar } from '../platform/personal-owner.js';
import { CapabilityError, ValidationError } from '../platform/errors.js';
import { approvalPool, type ApprovalShortfall, type PoolState } from './approval-budgets.js';

/**
 * Payments (SPEC §7.6). Cards are project/global RESOURCES; an agent never owns a
 * wallet. *Which* cards an agent may use is a capability (`use-card:<id>`); *how
 * much* it may spend is the budget lease (a number). Money lives in a shared
 * funding source + policy limits, not a per-card wallet.
 *
 * The rail is a pluggable PaymentProvider (mock now; Stripe Issuing / AP2 later)
 * behind this interface, so it can be swapped — and the implementation can live
 * in an editable layer so agents can repair it when a provider's API changes.
 */
export interface Card {
  id: string;
  provider: string;
  /** `user`: a person's own card (wiki features/personal-items § Cards), on the
   * vault-card rail, reaching every organization its owner belongs to. */
  scope: 'project' | 'organization' | 'global' | 'user';
  scopeId?: string; // projectId for project scope; organizationId for organization scope; userId for user scope; undefined for legacy global
  /** A person's card: who sees it, whose tasks pay without asking, who decides. */
  sharing?: PersonalSharing;
  label: string;
  cap: number; // hard ceiling enforced at authorization (cents)
  available: number; // funds available to spend (cents)
  merchantLock?: string[]; // allowed merchants (empty/undefined = any)
  externalId?: string;
  currency?: string;
  status?: string;
  cardholderId?: string;
  last4?: string;
  createdAt: number;
}

export interface CardSpec {
  scope: 'project' | 'organization' | 'global' | 'user';
  scopeId?: string;
  sharing?: PersonalSharing;
  label: string;
  cap: number;
  merchantLock?: string[];
  organizationId?: string;
  currency?: string;
  cardholderId?: string;
  /** Required by rails that register a card the human already holds (vault-card). */
  details?: CardDetails;
}

/** The secret half of a card. Never stored in the metadata index, never returned
 * to an agent — resolved out of the vault only to be typed into a checkout. */
export interface CardDetails {
  number: string;
  cvc: string;
  expMonth: number;
  expYear: number;
  /** Billing address. Optional, but many checkouts decline on AVS without it. */
  billing?: CardBillingAddress;
}

export interface CardBillingAddress {
  line1?: string;
  city?: string;
  postalCode?: string;
  country?: string;
}

/** Vault handle holding a registered card's secret half. */
export const cardSecretHandle = (cardId: string) => `payment:card:${cardId}`;
/** The CVC is its own secret (AU-31): the stored card secret alone (PAN, expiry,
 * billing) is never a complete card-not-present credential, and the fill
 * resolves the CVC only to type it. */
export const cardCvcHandle = (cardId: string) => `payment:card:${cardId}:cvc`;

/** The organization that owns a card's vault secrets (SS-1). */
export async function cardOwnerScope(store: Pick<Store, 'getProject'>, card: Pick<Card, 'scope' | 'scopeId'>): Promise<VaultScope> {
  // A person's card is under their own data key, shredded with their account.
  if (card.scope === 'user') return userScope(card.scopeId!);
  if (card.scope === 'organization') return organizationScope(card.scopeId!);
  if (card.scope === 'project') {
    const organizationId = (await store.getProject(card.scopeId!))?.organizationId;
    if (!organizationId) throw new Error('card project no longer exists');
    return organizationScope(organizationId);
  }
  return organizationScope('org_personal');
}

/** Move the CVC of every card stored before AU-31 out of its card secret,
 * dropping the card secret's history, which still holds it. Checked on every
 * boot, since a vault put back from before the split (a manual rollback)
 * holds combined secrets again; only card secrets are read. Returns how many
 * cards it separated. */
export async function separateStoredCardCvcs(broker: CredentialBroker): Promise<number> {
  let separated = 0;
  for (const handle of await broker.listHandles()) {
    if (!/^payment:card:[^:]+$/.test(handle)) continue;
    let details: Partial<CardDetails>;
    try { details = JSON.parse(await broker.resolve(handle, { caps: [`use-credential:${handle}`] })); }
    catch { continue; } // not card details; never block boot on one entry
    if (details?.cvc === undefined) continue;
    const { cvc, ...rest } = details;
    // The card's owner, as the data epoch 4 migration recorded it (it runs first).
    const scope = await broker.scopeOf(handle);
    if (!scope) continue;
    // One card must not stop the rest, nor the boot that runs this.
    try {
      (await broker.registerHandle(`${handle}:cvc`, String(cvc), scope));
      (await broker.registerHandle(handle, JSON.stringify(rest), scope, { history: false }));
      separated++;
    } catch (error) { console.error(`[payments] could not separate the CVC of ${handle}: ${(error as Error).message}`); }
  }
  return separated;
}

/**
 * What can still be spent on a card. `available` alone is not the answer: on an
 * issuing rail it is the *organization's* whole balance, shared by every card
 * that rail issued, so a card capped at $123 would otherwise report the org's
 * $250 as its remaining limit. A rail with no ceiling of its own (the human's
 * own virtual card, where only the issuer can decline) has nothing but funds —
 * and there `cap - spent` would double-count what `available` already reflects.
 */
export function cardRemaining(card: Pick<Card, 'cap' | 'available' | 'status'>, spent: number,
  enforcesCardCap = true): number {
  if (card.status === 'canceled') return 0;
  return Math.max(0, enforcesCardCap ? Math.min(card.available, card.cap - spent) : card.available);
}

export interface PaymentBalance {
  available: number;
  currency: string;
  fundingUrl?: string;
}

export interface PaymentCardholderInput {
  type: 'individual' | 'company';
  name: string;
  email?: string;
  phone?: string;
  address: { line1: string; line2?: string; city: string; state?: string; postalCode: string; country: string };
  firstName?: string;
  lastName?: string;
  dob?: { day: number; month: number; year: number };
}

export interface AuthorizeResult {
  ok: boolean;
  reason?: string;
  transactionId?: string;
}

/** How a user connects funding to a provider (SPEC §7.6). */
export interface ProviderInfo {
  name: string;
  label: string;
  /** 'local' = no external account (mock); 'card' = register a card you already
   *  hold; 'oauth' = connect a provider account that issues cards for you. */
  kind: 'local' | 'card' | 'oauth';
  /** Whether this deployment has a complete, usable connection flow. */
  available: boolean;
  connected: boolean;
  connectionStatus?: string;
  help?: string;
}
export interface PaymentConnectionContext {
  /** The tenant that owns the funding connection. */
  organizationId: string;
  userId?: string;
  redirectUri?: string;
}
export interface ConnectResult {
  status: 'connected' | 'awaiting_oauth' | 'unavailable';
  /** OAuth URL for the user to complete (kind 'oauth'). karmax never sees card data. */
  url?: string;
  detail?: string;
}

export interface PaymentProvider {
  readonly name: string;
  /** Immediate providers settle at request time; webhook providers reserve first. */
  readonly authorizationMode: 'immediate' | 'webhook';
  /** Whether `cap` is a ceiling the rail enforces independently of funds (default
   * true). A rail that only mirrors a limit the human set at their own issuer has
   * no second ceiling: spending past the declared figure means "top up", not
   * "denied". Enforcement there is the issuer's decline, never this number. */
  readonly enforcesCardCap?: boolean;
  provisionCard(spec: CardSpec): Promise<Card>;
  getCard(cardId: string): Promise<Card | undefined>;
  fund(cardId: string, amount: number): Promise<void>;
  /** Attempt a charge; the rail enforces the hard cap + merchant lock + funds. */
  authorize(cardId: string, amount: number, merchant?: string): Promise<AuthorizeResult>;
  /** Give back what `authorize` took from a card, for a charge that never
   * happened at the merchant. Only an immediate rail, whose charge tavya
   * records itself, has it; an issuing rail's own webhooks report declines
   * and refunds (`reversed`), so nobody's word replaces them. */
  restore?(cardId: string, amount: number): Promise<void>;
  /** Provider metadata for the connect surface. */
  describe(ctx?: PaymentConnectionContext): ProviderInfo | Promise<ProviderInfo>;
  /** Start (or report) connecting funding to this provider. */
  connect(ctx?: PaymentConnectionContext): Promise<ConnectResult>;
  balance(organizationId: string): Promise<PaymentBalance>;
  /** Where to add money, from what is stored alone (no call to the provider): a page that lists a spend reads it. */
  fundingUrl?(organizationId: string): Promise<string | undefined>;
  revoke(cardId: string): Promise<void>;
  /** Resolve the secret half so it can be typed into a checkout. Only rails that
   * move real money implement this; its presence is what makes a card fillable. */
  retrieveCardDetails?(cardId: string): Promise<CardDetails>;
  /** Issuing-only: rails that mint cards against a compliance record. A rail that
   * registers a card the human already holds has no cardholder surface. */
  listCardholders?(organizationId: string): Promise<any[]>;
  createCardholder?(organizationId: string, input: PaymentCardholderInput): Promise<any>;
}

/** Mock rail: card state lives in the karmax store. Real rails (Stripe) keep it provider-side. */
export class MockPaymentProvider implements PaymentProvider {
  readonly name = 'mock';
  readonly authorizationMode = 'immediate';
  constructor(private store: Store) {}

  async provisionCard(spec: { scope: 'project' | 'organization' | 'global'; scopeId?: string; label: string; cap: number; merchantLock?: string[] }): Promise<Card> {
    if (!Number.isSafeInteger(spec.cap) || spec.cap <= 0) throw new Error('card cap must be a positive number of cents');
    const card: Card = {
      id: newId('card'),
      provider: this.name,
      scope: spec.scope,
      scopeId: spec.scopeId,
      label: spec.label,
      cap: spec.cap,
      available: 0,
      merchantLock: spec.merchantLock,
      createdAt: Date.now(),
    };
    (await this.store.createCard(card));
    return card;
  }
  async getCard(cardId: string): Promise<Card | undefined> {
    return (await this.store.getCard(cardId));
  }
  async fund(cardId: string, amount: number): Promise<void> {
    // Balances change under the payment table lock (paymentTransaction).
    return this.store.paymentTransaction(async () => {
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('funding amount must be a positive number of cents');
    const c = (await this.store.getCard(cardId));
    if (!c) throw new Error('no such card');
    (await this.store.updateCard(cardId, { available: c.available + amount }));

    });
  }
  async authorize(cardId: string, amount: number, merchant?: string): Promise<AuthorizeResult> {
    return this.store.paymentTransaction(async () => {
    const c = (await this.store.getCard(cardId));
    if (!c) return { ok: false, reason: 'no such card' };
    if (!Number.isSafeInteger(amount) || amount <= 0) return { ok: false, reason: 'amount must be a positive number of cents' };
    if (c.merchantLock?.length && (!merchant || !c.merchantLock.includes(merchant))) return { ok: false, reason: 'merchant not allowed' };
    if ((await this.store.cardPaymentSpent(cardId, true)) + amount > c.cap) return { ok: false, reason: 'exceeds card cap' };
    if (amount > c.available) return { ok: false, reason: 'insufficient funds' };
    (await this.store.updateCard(cardId, { available: c.available - amount }));
    return { ok: true, transactionId: newId('txn') };

    });
  }
  async restore(cardId: string, amount: number): Promise<void> {
    const c = await this.store.getCard(cardId);
    if (c) await this.store.updateCard(cardId, { available: c.available + amount });
  }
  describe(): ProviderInfo {
    return { name: this.name, label: 'Local test funds', kind: 'local', available: true, connected: true,
      help: 'Simulated funds for testing payment policy. No real money moves.' };
  }
  async connect(): Promise<ConnectResult> {
    return { status: 'connected', detail: 'Local provider needs no connection — add and fund cards below.' };
  }
  async balance(organizationId: string): Promise<PaymentBalance> {
    return { available: (await this.store.listOrganizationCards(organizationId))
      .filter((card) => card.provider === this.name).reduce((sum, card) => sum + card.available, 0), currency: 'usd' };
  }
  async revoke(cardId: string): Promise<void> {
    return this.store.paymentTransaction(async () => {
    if (!(await this.store.getCard(cardId))) throw new Error('no such card');
    (await this.store.updateCard(cardId, { status: 'canceled', available: 0 }));

    });
  }
}

/**
 * The universal rail (SPEC §7.6): a virtual card the human already holds — from
 * their own bank, Revolut, Wise, a prepaid card — whose spending limit they set
 * with their own issuer.
 *
 * This is the rail that works in every country with no signup, because karmax
 * does not issue, fund, or authorize anything: the issuer declines when the
 * limit is reached, and "top up" means raising that limit. Karmax stores the
 * secret half in the vault and types it into checkout through the origin-checked
 * secure fill; the PAN never enters an agent's context.
 *
 * The trade against an issuing rail is honest and one-sided: karmax cannot read
 * the real balance, so `cap`/`available` here are the human's *declared* figure.
 * They drive fast failure and bookkeeping, not enforcement — a decline at the
 * issuer is the only authoritative answer.
 */
export class VaultCardProvider implements PaymentProvider {
  readonly name = 'vault-card';
  readonly authorizationMode = 'immediate';
  readonly enforcesCardCap = false;
  constructor(private store: Store, private broker: CredentialBroker) {}

  private validate(details: CardDetails | undefined): CardDetails {
    if (!details) throw new Error('card details are required to register a card');
    const number = String(details.number ?? '').replace(/[\s-]/g, '');
    if (!/^\d{12,19}$/.test(number) || !luhnValid(number))
      throw new Error('card number must be a valid 12–19 digit card number');
    if (!/^\d{3,4}$/.test(String(details.cvc ?? ''))) throw new Error('cvc must be 3 or 4 digits');
    const expMonth = Number(details.expMonth);
    const expYear = Number(details.expYear);
    if (!Number.isInteger(expMonth) || expMonth < 1 || expMonth > 12 || !Number.isInteger(expYear))
      throw new Error('card expiry must be a real month and year');
    const now = new Date();
    if (expYear < now.getFullYear() || (expYear === now.getFullYear() && expMonth < now.getMonth() + 1))
      throw new Error('card has already expired');
    const billing = Object.fromEntries(Object.entries(details.billing ?? {})
      .map(([field, value]) => [field, String(value ?? '').trim()]).filter(([, value]) => value));
    return { number, cvc: String(details.cvc), expMonth, expYear,
      ...(Object.keys(billing).length ? { billing } : {}) };
  }

  async provisionCard(spec: CardSpec): Promise<Card> {
    if (!Number.isSafeInteger(spec.cap) || spec.cap <= 0)
      throw new Error('card limit must be a positive number of cents');
    const details = this.validate(spec.details);
    const card: Card = {
      id: newId('card'), provider: this.name, scope: spec.scope, scopeId: spec.scopeId,
      label: spec.label, cap: spec.cap, available: spec.cap, merchantLock: spec.merchantLock,
      currency: (spec.currency ?? 'usd').toLowerCase(), status: 'active',
      last4: details.number.slice(-4), createdAt: Date.now(),
      ...(spec.scope === 'user' ? { sharing: normalizeSharing(spec.sharing) } : {}),
    };
    const { cvc, ...stored } = details;
    const scope = await cardOwnerScope(this.store, card);
    (await this.broker.registerHandle(cardCvcHandle(card.id), cvc, scope));
    (await this.broker.registerHandle(cardSecretHandle(card.id), JSON.stringify(stored), scope));
    try { (await this.store.createCard(card)); }
    catch (error) {
      (await this.broker.deleteHandle(cardSecretHandle(card.id)));
      (await this.broker.deleteHandle(cardCvcHandle(card.id)));
      throw error;
    }
    return card;
  }
  async getCard(cardId: string): Promise<Card | undefined> {
    const card = (await this.store.getCard(cardId)) as Card | undefined;
    return card?.provider === this.name ? card : undefined;
  }
  /** "Topping up" is the human raising the limit at their own issuer; karmax
   *  only mirrors that figure so it can fail fast before a decline. */
  async fund(cardId: string, amount: number): Promise<void> {
    if (!Number.isSafeInteger(amount) || amount <= 0)
      throw new Error('top-up amount must be a positive number of cents');
    await this.store.paymentTransaction(async () => {
      const card = await this.getCard(cardId);
      if (!card) throw new Error('no such card');
      if (card.status === 'canceled') throw new Error('card is not active');
      (await this.store.updateCard(cardId, { available: card.available + amount, cap: card.cap + amount }));
    });
  }
  async authorize(cardId: string, amount: number, merchant?: string): Promise<AuthorizeResult> {
    const card = await this.getCard(cardId);
    if (!card) return { ok: false, reason: 'no such card' };
    if (card.status === 'canceled') return { ok: false, reason: 'card is not active' };
    if (!Number.isSafeInteger(amount) || amount <= 0) return { ok: false, reason: 'amount must be a positive number of cents' };
    if (card.merchantLock?.length && (!merchant || !card.merchantLock.includes(merchant)))
      return { ok: false, reason: 'merchant not allowed' };
    if (amount > card.available) return { ok: false, reason: 'exceeds the declared remaining limit' };
    (await this.store.updateCard(cardId, { available: card.available - amount }));
    return { ok: true, transactionId: newId('txn') };
  }
  async restore(cardId: string, amount: number): Promise<void> {
    const card = await this.getCard(cardId);
    if (card) await this.store.updateCard(cardId, { available: Math.min(card.cap, card.available + amount) });
  }
  async retrieveCardDetails(cardId: string): Promise<CardDetails> {
    const card = await this.getCard(cardId);
    if (!card || card.status === 'canceled') throw new Error('card is not active');
    const handle = cardSecretHandle(cardId);
    const details = JSON.parse(await this.broker.resolve(handle, { caps: [`use-credential:${handle}`] })) as CardDetails;
    // A card stored before AU-31 still carries its CVC until boot separates it.
    const cvc = details.cvc ?? await this.broker.resolve(cardCvcHandle(cardId), { caps: [`use-credential:${cardCvcHandle(cardId)}`] });
    return { ...details, cvc };
  }
  describe(): ProviderInfo {
    return { name: this.name, label: 'Your own virtual card', kind: 'card', available: true, connected: true,
      help: 'Create a virtual card with a spending limit in your own banking app, then register it here. '
        + 'Your bank enforces the limit and declines when it runs out; raise the limit to top it up.' };
  }
  async connect(): Promise<ConnectResult> {
    return { status: 'connected', detail: 'Nothing to connect — register a card below.' };
  }
  async balance(organizationId: string): Promise<PaymentBalance> {
    return { available: (await this.store.listOrganizationCards(organizationId))
      .filter((card) => card.provider === this.name && card.status !== 'canceled')
      .reduce((sum, card) => sum + card.available, 0), currency: 'usd' };
  }
  /** Revoking must destroy the secret, not just hide the row. */
  async revoke(cardId: string): Promise<void> {
    if (!await this.getCard(cardId)) throw new Error('no such card');
    (await this.broker.deleteHandle(cardSecretHandle(cardId)));
    (await this.broker.deleteHandle(cardCvcHandle(cardId)));
    (await this.store.updateCard(cardId, { status: 'canceled', available: 0 }));
  }
}

/** Catches transposed/mistyped digits before a card is ever presented. */
function luhnValid(number: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = number.length - 1; i >= 0; i--) {
    let digit = number.charCodeAt(i) - 48;
    if (double) digit = digit > 4 ? digit * 2 - 9 : digit * 2;
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

const STRIPE_API_VERSION = '2025-03-31.basil';
export const STRIPE_CLIENT_ID_KEY = 'payments:stripe:client-id';
export const STRIPE_SECRET_KEY_HANDLE = 'platform:stripe:secret-key';
export const STRIPE_WEBHOOK_SECRET_HANDLE = 'platform:stripe:webhook-secret';
type FetchLike = typeof fetch;

export interface StripePlatformStatus {
  configured: boolean;
  clientId?: string;
  secretKeyConfigured: boolean;
  webhookConfigured: boolean;
  source: 'ui' | 'environment' | 'none';
}

/** Production Stripe Issuing rail. The deployment owns only the Connect
 * application credentials; every account id, balance, card, and ledger entry is
 * keyed to the organization that completed OAuth. */
export class StripeIssuingProvider implements PaymentProvider {
  readonly name = 'stripe';
  readonly authorizationMode = 'webhook';
  constructor(private store?: Store, private fetcher: FetchLike = fetch,
    private env: NodeJS.ProcessEnv = process.env, private broker?: CredentialBroker) {}

  private async configured(): Promise<boolean> {
    return Boolean(this.store && (await this.clientId()) && await this.hasSecret(STRIPE_SECRET_KEY_HANDLE, 'STRIPE_SECRET_KEY'));
  }
  private async clientId(): Promise<string | undefined> {
    return (await this.store?.kvGet(STRIPE_CLIENT_ID_KEY))?.trim() || this.env.STRIPE_CLIENT_ID?.trim() || undefined;
  }
  private async hasSecret(handle: string, environmentName: 'STRIPE_SECRET_KEY' | 'STRIPE_WEBHOOK_SECRET'): Promise<boolean> {
    return Boolean(await this.broker?.hasHandle(handle) || this.env[environmentName]);
  }
  private async secret(handle: string, environmentName: 'STRIPE_SECRET_KEY' | 'STRIPE_WEBHOOK_SECRET'): Promise<string | undefined> {
    if (await this.broker?.hasHandle(handle))
      return this.broker!.resolve(handle, { caps: [`use-credential:${handle}`] });
    return this.env[environmentName];
  }
  async platformStatus(): Promise<StripePlatformStatus> {
    const clientId = (await this.clientId());
    const uiManaged = Boolean((await this.store?.kvGet(STRIPE_CLIENT_ID_KEY))
      || await this.broker?.hasHandle(STRIPE_SECRET_KEY_HANDLE)
      || await this.broker?.hasHandle(STRIPE_WEBHOOK_SECRET_HANDLE));
    const secretKeyConfigured = await this.hasSecret(STRIPE_SECRET_KEY_HANDLE, 'STRIPE_SECRET_KEY');
    return {
      configured: Boolean(this.store && clientId && secretKeyConfigured),
      ...(clientId ? { clientId } : {}),
      secretKeyConfigured,
      webhookConfigured: await this.hasSecret(STRIPE_WEBHOOK_SECRET_HANDLE, 'STRIPE_WEBHOOK_SECRET'),
      source: uiManaged ? 'ui' : clientId || secretKeyConfigured || this.env.STRIPE_WEBHOOK_SECRET ? 'environment' : 'none',
    };
  }
  async configurePlatform(input: { clientId: string; secretKey?: string; webhookSecret?: string }): Promise<StripePlatformStatus> {
    const store = this.requireStore();
    if (!this.broker) throw new Error(`${BRAND} encrypted secret storage is unavailable`);
    const clientId = input.clientId.trim();
    const secretKey = input.secretKey?.trim();
    const webhookSecret = input.webhookSecret?.trim();
    if (!/^ca_[A-Za-z0-9_]+$/.test(clientId)) throw new Error('Stripe Connect client ID must start with ca_');
    if (secretKey && !/^sk_(?:test|live)_\S+$/.test(secretKey))
      throw new Error('Stripe secret key must be an sk_test_… or sk_live_… key');
    if (webhookSecret && !/^whsec_\S+$/.test(webhookSecret))
      throw new Error('Stripe webhook signing secret must start with whsec_');
    if (!secretKey && !await this.hasSecret(STRIPE_SECRET_KEY_HANDLE, 'STRIPE_SECRET_KEY'))
      throw new Error('Stripe secret key is required');
    (await store.kvSet(STRIPE_CLIENT_ID_KEY, clientId));
    if (secretKey) (await this.broker.registerHandle(STRIPE_SECRET_KEY_HANDLE, secretKey, INSTALLATION_SCOPE));
    if (webhookSecret) (await this.broker.registerHandle(STRIPE_WEBHOOK_SECRET_HANDLE, webhookSecret, INSTALLATION_SCOPE));
    return (await this.platformStatus());
  }
  private requireStore(): Store {
    if (!this.store) throw new Error('Stripe Issuing store is unavailable');
    return this.store;
  }
  private async connection(organizationId: string): Promise<any> {
    const value = (await this.requireStore().getPaymentConnection(organizationId, this.name));
    if (!value || value.status !== 'ready') throw new Error('Stripe is not connected for this organization');
    return value;
  }
  private async organizationForCard(card: Card): Promise<string> {
    if (card.scope === 'organization') return card.scopeId!;
    if (card.scope === 'project') return (await this.requireStore().getProject(card.scopeId!))?.organizationId
      ?? (() => { throw new Error('card project no longer exists'); })();
    return 'org_personal';
  }
  private async request(method: string, path: string, accountId?: string,
    params?: Record<string, unknown>, idempotencyKey?: string): Promise<any> {
    const key = await this.secret(STRIPE_SECRET_KEY_HANDLE, 'STRIPE_SECRET_KEY');
    if (!key) throw new Error('Stripe platform secret is not configured');
    const headers: Record<string, string> = {
      authorization: `Bearer ${key}`,
      'stripe-version': this.env.STRIPE_API_VERSION || STRIPE_API_VERSION,
    };
    if (accountId) headers['stripe-account'] = accountId;
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
    let body: string | undefined;
    if (params) {
      const form = new URLSearchParams();
      for (const [name, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) form.set(name, String(value));
      }
      body = form.toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
    const response = await this.fetcher(`https://api.stripe.com${path}`, { method, headers, ...(body ? { body } : {}) });
    const value = await response.json().catch(() => ({})) as any;
    if (!response.ok) throw new Error(value?.error?.message ?? value?.error_description ?? `Stripe API returned ${response.status}`);
    return value;
  }
  async describe(ctx?: PaymentConnectionContext): Promise<ProviderInfo> {
    const connection = ctx && (await this.store?.getPaymentConnection(ctx.organizationId, this.name));
    const available = (await this.configured());
    return {
      name: this.name,
      label: 'Stripe Issuing',
      kind: 'oauth',
      available,
      connected: Boolean(connection?.status === 'ready'),
      connectionStatus: connection?.status,
      help: connection?.status === 'ready'
        ? `Connected to ${connection.accountId}${connection.livemode ? ' (live)' : ' (test)'}. Funds come from this organization's Stripe Issuing balance.${await this.hasSecret(STRIPE_WEBHOOK_SECRET_HANDLE, 'STRIPE_WEBHOOK_SECRET') ? '' : ' Add the webhook signing secret in Stripe platform setup before issuing active cards.'}`
        : connection?.status === 'attention'
          ? `Connected account ${connection.accountId} needs Stripe Issuing activated before ${BRAND} can issue cards.`
        : available
          ? `Connect this organization’s Stripe account. The deployment Connect app identifies ${BRAND}; it does not fund cards.`
          : 'An installation administrator must complete Stripe platform setup before organizations can connect.',
    };
  }
  async connect(ctx?: PaymentConnectionContext): Promise<ConnectResult> {
    if (!ctx || !(await this.configured()) || !ctx.redirectUri) return { status: 'unavailable',
      detail: 'Stripe Connect needs deployment client/secret configuration and a public callback URL before each organization can connect its own account.' };
    const existing = (await this.store!.getPaymentConnection(ctx.organizationId, this.name));
    if (existing?.status === 'ready') return { status: 'connected', detail: `Connected to ${existing.accountId}.` };
    const state = (await this.store!.createPaymentOAuthState({
      organizationId: ctx.organizationId, userId: ctx.userId, redirectUri: ctx.redirectUri,
    }));
    const url = new URL('https://connect.stripe.com/oauth/authorize');
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'read_write');
    url.searchParams.set('client_id', (await this.clientId())!);
    url.searchParams.set('redirect_uri', ctx.redirectUri);
    url.searchParams.set('state', state);
    return { status: 'awaiting_oauth', url: url.toString(),
      detail: 'Authorize this organization’s Stripe account. Its Issuing balance remains separate from every other organization.' };
  }
  async completeOAuth(state: string, code: string, userId: string): Promise<any> {
    if (!(await this.configured())) throw new Error('Stripe Connect is not configured');
    const pending = (await this.store!.consumePaymentOAuthState(state, userId));
    if (!pending) throw new Error('Stripe connection state is invalid, expired, or already used');
    const form = new URLSearchParams({
      client_secret: (await this.secret(STRIPE_SECRET_KEY_HANDLE, 'STRIPE_SECRET_KEY'))!,
      code,
      grant_type: 'authorization_code',
    });
    const response = await this.fetcher('https://connect.stripe.com/oauth/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString(),
    });
    const token = await response.json().catch(() => ({})) as any;
    if (!response.ok || !token.stripe_user_id)
      throw new Error(token.error_description ?? token.error ?? `Stripe OAuth returned ${response.status}`);
    const account = await this.request('GET', '/v1/account', token.stripe_user_id);
    const capability = account.capabilities?.card_issuing;
    const saved = (await this.store!.upsertPaymentConnection({
      organizationId: pending.organizationId,
      provider: this.name,
      accountId: token.stripe_user_id,
      status: capability === 'active' ? 'ready' : 'attention',
      livemode: Boolean(token.livemode),
      details: { businessName: account.business_profile?.name ?? account.settings?.dashboard?.display_name,
        country: account.country, cardIssuing: capability ?? 'unknown' },
    }));
    const settings = (await this.store!.getSettings(`organization:${pending.organizationId}`, 'payments')) ?? {};
    (await this.store!.setSettings(`organization:${pending.organizationId}`, 'payments', { ...settings, provider: this.name }));
    return saved;
  }
  async disconnect(organizationId: string): Promise<void> {
    const connection = (await this.requireStore().getPaymentConnection(organizationId, this.name));
    if (!connection) throw new Error('Stripe is not connected for this organization');
    for (const card of (await this.requireStore().listOrganizationCards(organizationId))
      .filter((candidate) => candidate.provider === this.name && candidate.status !== 'canceled')) {
      if (card.externalId) await this.request('POST',
        `/v1/issuing/cards/${encodeURIComponent(card.externalId)}`, connection.accountId,
        { status: 'canceled', cancellation_reason: 'lost' }, `karmax-disconnect-revoke-${card.id}`);
      (await this.requireStore().updateCard(card.id, { status: 'canceled', available: 0 }));
    }
    const form = new URLSearchParams({
      client_id: (await this.clientId())!,
      stripe_user_id: connection.accountId,
    });
    const response = await this.fetcher('https://connect.stripe.com/oauth/deauthorize', {
      method: 'POST',
      headers: { authorization: `Bearer ${(await this.secret(STRIPE_SECRET_KEY_HANDLE, 'STRIPE_SECRET_KEY'))!}`,
        'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    const value = await response.json().catch(() => ({})) as any;
    if (!response.ok) throw new Error(value.error_description ?? value.error ?? `Stripe deauthorization returned ${response.status}`);
    (await this.store!.deletePaymentConnection(organizationId, this.name));
  }
  async provisionCard(spec: CardSpec): Promise<Card> {
    if (!spec.cardholderId) throw new Error('Stripe Issuing cardholder is required');
    if (!Number.isSafeInteger(spec.cap) || spec.cap <= 0) throw new Error('card cap must be a positive number of cents');
    if (!await this.hasSecret(STRIPE_WEBHOOK_SECRET_HANDLE, 'STRIPE_WEBHOOK_SECRET'))
      throw new Error('A Stripe webhook signing secret is required before issuing active cards');
    const organizationId = spec.organizationId
      ?? (spec.scope === 'organization' ? spec.scopeId : spec.scope === 'project'
        ? (await this.requireStore().getProject(spec.scopeId!))?.organizationId : 'org_personal');
    if (!organizationId) throw new Error('card organization is required');
    const connection = (await this.connection(organizationId));
    if (!spec.label.trim() || (await this.requireStore().listOrganizationCards(organizationId))
      .some(card => card.label.trim().toLowerCase() === spec.label.trim().toLowerCase()))
      throw new Error('Card name must be unique in the organization');
    const balance = await this.balance(organizationId);
    const id = newId('card');
    const currency = (spec.currency ?? 'usd').toLowerCase();
    const remote = await this.request('POST', '/v1/issuing/cards', connection.accountId, {
      cardholder: spec.cardholderId,
      currency,
      type: 'virtual',
      status: 'inactive',
      'spending_controls[spending_limits][0][amount]': spec.cap,
      'spending_controls[spending_limits][0][interval]': 'all_time',
      'spending_controls[spending_limits_currency]': currency,
      'metadata[karmax_card_id]': id,
      'metadata[karmax_organization_id]': organizationId,
    }, `karmax-card-${id}`);
    const card: Card = {
      id, provider: this.name, scope: spec.scope, scopeId: spec.scopeId, label: spec.label,
      cap: spec.cap, available: balance.available, merchantLock: spec.merchantLock,
      externalId: remote.id, currency, status: 'inactive', cardholderId: spec.cardholderId,
      last4: remote.last4, createdAt: Date.now(),
    };
    try {
      await this.requireStore().createCard(card);
      await this.request('POST', `/v1/issuing/cards/${encodeURIComponent(remote.id)}`, connection.accountId,
        { status: 'active' }, `karmax-activate-${id}`);
      await this.requireStore().updateCard(id, { status: 'active' });
      return { ...card, status: 'active' };
    } catch (error) {
      await this.request('POST', `/v1/issuing/cards/${encodeURIComponent(remote.id)}`, connection.accountId,
        { status: 'canceled', cancellation_reason: 'lost' }, `karmax-failed-provision-${id}`);
      await this.requireStore().updateCard(id, { status: 'canceled', available: 0 });
      throw error;
    }
  }
  async getCard(cardId: string): Promise<Card | undefined> {
    const card = (await this.store?.getCard(cardId)) as Card | undefined;
    if (!card || card.provider !== this.name || !card.externalId) return undefined;
    const connection = (await this.connection((await this.organizationForCard(card))));
    const remote = await this.request('GET', `/v1/issuing/cards/${encodeURIComponent(card.externalId)}`, connection.accountId);
    const balance = await this.balance((await this.organizationForCard(card)));
    (await this.store!.updateCard(card.id, { status: remote.status, last4: remote.last4, available: balance.available }));
    return (await this.store!.getCard(card.id));
  }
  async fund(): Promise<void> {
    throw new Error('Stripe cards draw from the organization Issuing balance; fund it in Stripe');
  }
  async authorize(): Promise<AuthorizeResult> {
    return { ok: true, reason: 'reserved for Stripe real-time authorization' };
  }
  async balance(organizationId: string): Promise<PaymentBalance> {
    const connection = (await this.connection(organizationId));
    const value = await this.request('GET', '/v1/balance', connection.accountId);
    const currency = String(((await this.store!.getSettings(`organization:${organizationId}`, 'payments')) as any)?.currency ?? 'usd');
    const amount = Number(value.issuing?.available?.find((entry: any) => entry.currency === currency)?.amount ?? 0);
    return { available: amount, currency, fundingUrl: StripeIssuingProvider.topUpPage(connection) };
  }
  async fundingUrl(organizationId: string): Promise<string | undefined> {
    return StripeIssuingProvider.topUpPage(await this.connection(organizationId));
  }
  /** Stripe's Issuing top-up page of a connected account. */
  private static topUpPage(connection: { livemode?: boolean; accountId: string }): string {
    return `https://dashboard.stripe.com${connection.livemode ? '' : '/test'}/connect/accounts/${connection.accountId}/issuing/balance`;
  }
  async revoke(cardId: string): Promise<void> {
    const card = (await this.store?.getCard(cardId)) as Card | undefined;
    if (!card?.externalId || card.provider !== this.name) throw new Error('no such Stripe card');
    const connection = (await this.connection((await this.organizationForCard(card))));
    await this.request('POST', `/v1/issuing/cards/${encodeURIComponent(card.externalId)}`,
      connection.accountId, { status: 'canceled', cancellation_reason: 'lost' }, `karmax-revoke-${card.id}`);
    (await this.store!.updateCard(card.id, { status: 'canceled', available: 0 }));
  }
  async listCardholders(organizationId: string): Promise<any[]> {
    const connection = (await this.connection(organizationId));
    const value = await this.request('GET', '/v1/issuing/cardholders?limit=100', connection.accountId);
    return (value.data ?? []).map((holder: any) => ({
      id: holder.id, name: holder.name, type: holder.type, status: holder.status,
      requirements: holder.requirements,
    }));
  }
  async createCardholder(organizationId: string, input: PaymentCardholderInput): Promise<any> {
    const connection = (await this.connection(organizationId));
    const name = input.name.trim();
    const address = input.address;
    if (!name) throw new Error('cardholder name is required');
    if (name.length > 24) throw new Error('cardholder name must be 24 characters or fewer');
    if (!address.line1.trim() || !address.city.trim() || !address.postalCode.trim())
      throw new Error('cardholder billing street, city, and postal code are required');
    if (!/^[A-Za-z]{2}$/.test(address.country.trim()))
      throw new Error('cardholder billing country must be a two-letter country code');
    if (input.type === 'individual' && (!input.firstName?.trim() || !input.lastName?.trim() || !input.dob))
      throw new Error('individual cardholders require legal first name, last name, and date of birth');
    const p: Record<string, unknown> = {
      type: input.type, name, status: 'active', email: input.email,
      phone_number: input.phone,
      'billing[address][line1]': address.line1.trim(),
      'billing[address][line2]': address.line2?.trim(),
      'billing[address][city]': address.city.trim(),
      'billing[address][state]': address.state?.trim(),
      'billing[address][postal_code]': address.postalCode.trim(),
      'billing[address][country]': address.country.trim().toUpperCase(),
      'metadata[karmax_organization_id]': organizationId,
    };
    if (input.type === 'individual') {
      p['individual[first_name]'] = input.firstName;
      p['individual[last_name]'] = input.lastName;
      p['individual[dob][day]'] = input.dob?.day;
      p['individual[dob][month]'] = input.dob?.month;
      p['individual[dob][year]'] = input.dob?.year;
    }
    return this.request('POST', '/v1/issuing/cardholders', connection.accountId, p,
      `karmax-cardholder-${organizationId}-${crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 24)}`);
  }
  async retrieveCardDetails(cardId: string): Promise<{ number: string; cvc: string; expMonth: number; expYear: number }> {
    const card = (await this.store?.getCard(cardId)) as Card | undefined;
    if (!card?.externalId || card.provider !== this.name) throw new Error('no such Stripe card');
    const connection = (await this.connection((await this.organizationForCard(card))));
    const remote = await this.request('GET',
      `/v1/issuing/cards/${encodeURIComponent(card.externalId)}?expand[]=number&expand[]=cvc`, connection.accountId);
    if (!remote.number || !remote.cvc) throw new Error('Stripe did not return virtual card details');
    return { number: remote.number, cvc: remote.cvc, expMonth: remote.exp_month, expYear: remote.exp_year };
  }
  async webhookSignatureValid(raw: Buffer, signature: string | undefined, now = Date.now()): Promise<boolean> {
    const secret = await this.secret(STRIPE_WEBHOOK_SECRET_HANDLE, 'STRIPE_WEBHOOK_SECRET');
    if (!secret || !signature) return false;
    const parts = signature.split(',').map((part) => part.split('=', 2));
    const timestamp = Number(parts.find(([key]) => key === 't')?.[1]);
    const signatures = parts.filter(([key]) => key === 'v1').map(([, value]) => value);
    if (!Number.isFinite(timestamp) || Math.abs(now / 1000 - timestamp) > 300) return false;
    const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${raw.toString('utf8')}`).digest('hex');
    return signatures.some((value) => value?.length === expected.length
      && crypto.timingSafeEqual(Buffer.from(value), Buffer.from(expected)));
  }
  async handleWebhook(raw: Buffer, signature?: string): Promise<{ status: number; body: any; stripeVersion?: string }> {
    if (!await this.webhookSignatureValid(raw, signature)) return { status: 400, body: { error: 'invalid Stripe signature' } };
    const event = JSON.parse(raw.toString('utf8')) as any;
    const previous = (await this.store!.getPaymentEvent(this.name, event.id));
    if (previous?.decision) return { status: 200, body: previous.decision, stripeVersion: STRIPE_API_VERSION };
    const connection = event.account ? (await this.store!.getPaymentConnectionByAccount(this.name, event.account)) : undefined;
    if (!connection) return { status: 200, body: { received: true } };
    const object = event.data?.object ?? {};
    if (event.type === 'issuing_authorization.request') {
      const externalCardId = typeof object.card === 'string' ? object.card : object.card?.id;
      const card = externalCardId ? (await this.store!.getCardByExternalId(this.name, externalCardId)) : undefined;
      const amount = Number(object.pending_request?.amount ?? object.amount ?? 0);
      const merchant = object.merchant_data?.name ?? object.merchant_data?.url;
      let decision: { approved: boolean } = { approved: false };
      if (card && card.status === 'active' && (await this.organizationForCard(card)) === connection.organizationId
        && String(object.currency ?? card.currency ?? 'usd').toLowerCase() === String(card.currency ?? 'usd').toLowerCase()) {
        // `amount` is what the rail is really authorizing, which the reservation
        // is only an upper bound on — consume it at that figure, not at the bound.
        const request = (await this.store!.findPaymentAuthorization(card.id, amount,
          { name: object.merchant_data?.name, url: object.merchant_data?.url }));
        if (request && (await this.store!.consumePaymentAuthorization(request.id, object.id, amount))) {
          decision = { approved: true };
          (await this.store!.upsertPaymentTransaction({
            organizationId: connection.organizationId, projectId: request.projectId, taskId: request.taskId,
            cardId: card.id, spendRequestId: request.id, provider: this.name, providerId: object.id,
            kind: 'authorization', status: 'approved', amount, currency: object.currency,
            merchant, raw: object, createdAt: Number(object.created ?? Date.now() / 1000) * 1000,
          }));
        }
      }
      (await this.store!.recordPaymentEvent({ provider: this.name, eventId: event.id,
        organizationId: connection.organizationId, type: event.type, decision }));
      return { status: 200, body: decision, stripeVersion: this.env.STRIPE_API_VERSION || STRIPE_API_VERSION };
    }
    (await this.reconcileEvent(connection.organizationId, event));
    (await this.store!.recordPaymentEvent({ provider: this.name, eventId: event.id,
      organizationId: connection.organizationId, type: event.type }));
    return { status: 200, body: { received: true } };
  }
  private async reconcileEvent(organizationId: string, event: any): Promise<void> {
    const object = event.data?.object ?? {};
    const externalCardId = typeof object.card === 'string' ? object.card : object.card?.id;
    const card = externalCardId ? (await this.store!.getCardByExternalId(this.name, externalCardId)) : undefined;
    if (card && (await this.organizationForCard(card)) !== organizationId) return;
    if (event.type === 'issuing_card.updated' && card) {
      (await this.store!.updateCard(card.id, { status: object.status, last4: object.last4 }));
      return;
    }
    if (event.type === 'account.application.deauthorized') {
      for (const candidate of (await this.store!.listOrganizationCards(organizationId))
        .filter((value) => value.provider === this.name))
        (await this.store!.updateCard(candidate.id, { status: 'canceled', available: 0 }));
      (await this.store!.deletePaymentConnection(organizationId, this.name));
      return;
    }
    if (event.type.startsWith('issuing_dispute.')) {
      const transactionId = typeof object.transaction === 'string'
        ? object.transaction : object.transaction?.id;
      const transaction = transactionId
        ? (await this.store!.getPaymentTransactionByProviderId(this.name, transactionId))
        : undefined;
      (await this.store!.upsertPaymentTransaction({
        organizationId,
        projectId: transaction?.projectId,
        taskId: transaction?.taskId,
        cardId: transaction?.cardId,
        spendRequestId: transaction?.spendRequestId,
        provider: this.name,
        providerId: object.id,
        kind: 'dispute',
        status: object.status ?? event.type.slice('issuing_dispute.'.length),
        amount: Number(object.amount ?? transaction?.amount ?? 0),
        currency: object.currency ?? transaction?.currency ?? 'usd',
        merchant: transaction?.merchant,
        raw: object,
        createdAt: Number(object.created ?? Date.now() / 1000) * 1000,
      }));
      return;
    }
    if (!card || (!event.type.startsWith('issuing_authorization.') && !event.type.startsWith('issuing_transaction.'))) return;
    const authorizationId = event.type.startsWith('issuing_authorization.')
      ? object.id : typeof object.authorization === 'string' ? object.authorization : object.authorization?.id;
    const request = authorizationId
      ? (await this.store!.listPaymentSpendRequests({ organizationId })).find((value) => value.providerAuthorizationId === authorizationId)
      : undefined;
    (await this.store!.upsertPaymentTransaction({
      organizationId, projectId: request?.projectId, taskId: request?.taskId, cardId: card.id,
      spendRequestId: request?.id, provider: this.name, providerId: object.id,
      kind: event.type.startsWith('issuing_transaction.') ? 'transaction' : 'authorization',
      status: object.status ?? (object.approved ? 'approved' : 'declined'),
      amount: Number(object.amount ?? 0), currency: object.currency ?? card.currency ?? 'usd',
      merchant: object.merchant_data?.name, raw: object,
      createdAt: Number(object.created ?? Date.now() / 1000) * 1000,
    }));
    if (request && event.type.startsWith('issuing_authorization.')) {
      if (object.status === 'reversed')
        (await this.store!.updatePaymentSpendRequest(request.id, { status: 'reversed', reason: 'authorization reversed' }));
      else if (object.approved === false)
        (await this.store!.updatePaymentSpendRequest(request.id, { status: 'denied', reason: 'authorization declined by Stripe' }));
    }
    if (request && event.type.startsWith('issuing_transaction.')) {
      const transactionType = String(object.type ?? '').toLowerCase();
      const transactionStatus = String(object.status ?? '').toLowerCase();
      // Stripe signs an issuing transaction from the cardholder's side — a capture
      // is negative, a refund positive. Only the magnitude is money that moved.
      const moved = Math.abs(Number(object.amount ?? 0)) || request.amount;
      if (transactionType === 'refund' || transactionStatus === 'reversed') {
        // A refund can be partial: it releases what came back, not the whole
        // charge. Only when nothing is left does the request stop being a spend.
        const amount = Math.max(0, request.amount - moved);
        (await this.store!.updatePaymentSpendRequest(request.id, amount
          ? { amount }
          : { status: 'reversed', reason: 'refunded at the rail' }));
      } else if (transactionType === 'capture' || transactionStatus === 'complete') {
        // The capture is the final word on the amount — a partial capture, a tip,
        // or an FX difference all land here, and all of them are what the cap owes.
        (await this.store!.updatePaymentSpendRequest(request.id, { status: 'settled', amount: moved }));
      }
    }
  }
}

export class PaymentRegistry {
  private providers = new Map<string, PaymentProvider>();
  constructor(private store?: Store) {}
  register(p: PaymentProvider) {
    this.providers.set(p.name, p);
  }
  get(name = 'mock'): PaymentProvider {
    const p = this.providers.get(name);
    if (!p) throw new Error(`no payment provider "${name}"`);
    return p;
  }
  async list(ctx?: PaymentConnectionContext): Promise<ProviderInfo[]> {
    return (await __asyncCollections.map([...this.providers.values()], async (p) => (await p.describe(ctx))));
  }
  forCard(card: Pick<Card, 'provider'>): PaymentProvider {
    return this.get(card.provider);
  }
  async active(organizationId: string): Promise<PaymentProvider> {
    const selected = (this.providers.values().next().value as PaymentProvider | undefined)?.name ?? 'mock';
    const name = ((await this.store?.getSettings(`organization:${organizationId}`, 'payments')) as any)?.provider
      ?? selected;
    const provider = this.providers.get(name);
    return provider && (await provider.describe({ organizationId })).connected ? provider : this.get('mock');
  }
}

// ── the four-outcome decision (pure; SPEC §7.6 + the converged design) ────────

export type SpendStatus = 'granted' | 'needs_approval' | 'needs_funding' | 'denied';
export interface SpendDecision {
  status: SpendStatus;
  reason?: string;
  shortfall?: number; // for needs_funding: amount the human must add
}

export interface SpendInputs {
  amount: number;
  /** the agent's allowance for this scope (cents); undefined = unlimited policy. */
  allowance?: number;
  /** total already spent against the allowance (cents). */
  spent: number;
  /** @deprecated Ignored. Approval depends only on the cumulative task budget. */
  threshold?: number;
  /** funds available on the card (cents). */
  available: number;
  /** the card's hard cap (cents) — a single charge over this is declined by the rail. */
  hardCap: number;
  merchant?: string;
  merchantLock?: string[];
  /** The budget's currency, for the reason an approver reads (amounts are its minor units). */
  currency?: string;
}

/**
 * Decide a spend: hard cap → denied; over budget → needs_approval;
 * within policy but underfunded → needs_funding; else
 * granted. Funding availability is orthogonal to the policy limits.
 */
export function evaluateSpend(i: SpendInputs): SpendDecision {
  if (i.amount <= 0) return { status: 'denied', reason: 'amount must be positive' };
  if (i.merchantLock?.length && (!i.merchant || !i.merchantLock.includes(i.merchant))) {
    return { status: 'denied', reason: i.merchant
      ? `merchant "${i.merchant}" not allowed on this card`
      : 'merchant is required for a merchant-locked card' };
  }
  if (i.amount > i.hardCap) return { status: 'denied', reason: 'exceeds the card hard cap' };
  if (i.allowance !== undefined && i.spent + i.amount > i.allowance) {
    const code = (i.currency ?? 'usd').toUpperCase();
    const money = (minor: number) => `${formatMinorUnits(minor, code)} ${code}`;
    return { status: 'needs_approval', reason: `over the task budget (${money(i.spent)} spent + ${money(i.amount)} > ${money(i.allowance)})` };
  }
  if (i.amount > i.available) {
    return { status: 'needs_funding', reason: 'insufficient funds on the card', shortfall: i.amount - i.available };
  }
  return { status: 'granted' };
}

// ── the service that ties policy (settings) + funds (provider) together ───────

export interface SpendCtx {
  projectId: string;
  taskId: string;
  /** Owning organization; cards are org-scoped so a task only spends from its
   *  own tenant's cards. Falls back to the project's org when omitted. */
  organizationId?: string;
  /** Optional explicit card attenuation. No use-card capability means all cards
   * visible to the project; once present, only matching cards are eligible. */
  capabilities?: string[];
  /** Which of the task's agents spends (from its token; absent ⇒ the main
   * agent). An agent with its own authority spends only from the cards it was
   * given, and within its own budget as well as the task's. */
  participant?: string;
}
/** What keeps a card from a task (`BudgetService.verdicts`), and whose choice it is. */
export interface CardBlock {
  /** task: not among its cards; agent: not its agent's; ancestor-cards: a task
   * it spends under limits its cards; authority / ancestor-authority: no `use-card:` for it. */
  kind: 'task' | 'agent' | 'ancestor-cards' | 'authority' | 'ancestor-authority';
  reason: string;
  /** The task whose choice excludes it, for the ancestor kinds. */
  by?: { id: string; num?: number | null; title: string; projectId: string };
}
type CardVerdict = { card: Card; tier?: ResolutionTier; blocked?: CardBlock };
export interface SpendArgs {
  amount: number;
  merchant?: string;
  why?: string;
  cardId?: string;
  cardName?: string;
}
export interface SpendResult extends SpendDecision {
  cardId?: string;
  /** The card is this person's own: they (or their Authorizer) decide what it asks. */
  ownerUserId?: string;
  /** Lowercase ISO 4217 code of the request's amount (minor units). */
  currency?: string;
  transactionId?: string;
  requestId?: string;
  fundingUrl?: string;
  /** The approver's approval budget could not cover this approval (wiki features/approval-budgets): it still waits. */
  approvalShort?: ApprovalShortfall;
}

export class BudgetService {
  constructor(
    private store: Store,
    private rails: PaymentProvider | PaymentRegistry,
  ) {}

  private provider(card: Card): PaymentProvider {
    return this.rails instanceof PaymentRegistry ? this.rails.forCard(card) : this.rails;
  }

  /** Where to add money for a spend waiting on funding (Stripe's top-up page), as request_spend answered it: an organization's or project's card only. */
  async fundingUrl(request: { status: string; cardId?: string | null; organizationId: string }): Promise<string | undefined> {
    if (request.status !== 'needs_funding' || !request.cardId) return undefined;
    const card = (await this.store.getCard(request.cardId)) as Card | undefined;
    if (!card || card.scope === 'user') return undefined;
    // Built from the stored connection: a Status or For me read never calls the provider.
    const provider = this.provider(card);
    return provider.fundingUrl ? provider.fundingUrl(request.organizationId).catch(() => undefined) : undefined;
  }

  async policy(projectId: string, taskId?: string): Promise<PaymentPolicy> {
    const policy = await resolvePaymentPolicy(this.store, projectId, taskId);
    if (taskId) for (const ancestorId of (await this.store.paymentBudgetFamily(taskId)).ancestorIds) {
      const ancestor = await this.store.getTask(ancestorId);
      const inherited = await resolvePaymentPolicy(this.store, ancestor!.projectId, ancestorId);
      if (inherited.budget === null) {}
      else if (policy.budget === null) Object.assign(policy, { budget: inherited.budget, currency: inherited.currency });
      else if (inherited.currency === policy.currency) policy.budget = Math.min(policy.budget, inherited.budget);
      // Budgets in two currencies cannot be compared: every spend asks.
      else policy.budget = 0;
      if (inherited.cardIds) policy.cardIds = policy.cardIds ? policy.cardIds.filter(id => inherited.cardIds!.includes(id)) : inherited.cardIds;
    }
    return policy;
  }

  private async spent(taskId: string, currency: string): Promise<number> {
    return (await this.store.paymentSpent(taskId, true, currency));
  }

  /** An agent's own payment policy, when its authority sets one. */
  private async ownPolicy(taskId: string, participant: string | undefined) {
    if (!participant) return undefined;
    return participantAuthorization((await this.store.getTask(taskId))?.params, participant)?.paymentPolicy;
  }

  /**
   * What one agent may spend: the task's cards narrowed to the agent's own, and
   * a budget that is the smaller of what is left of the task's and what is left
   * of the agent's own (which counts only that agent's payments). `budget` and
   * `spent` are the agent's, so `budget - spent` is exactly what it has left.
   */
  async participantPolicy(projectId: string, taskId: string, participant?: string): Promise<PaymentPolicy & { spent: number; own?: true }> {
    const task = (await this.policy(projectId, taskId));
    const taskSpent = (await this.spent(taskId, task.currency));
    const own = (await this.ownPolicy(taskId, participant));
    if (!own) return { ...task, spent: taskSpent };
    const cardIds = own.cardIds ? task.cardIds.filter((id) => own.cardIds!.includes(id)) : task.cardIds;
    if (own.budget === undefined || own.budget === null) return { ...task, cardIds, spent: taskSpent };
    const spent = (await this.store.paymentSpent(taskId, false, task.currency, participant));
    // Budgets in two currencies cannot be compared: every spend asks.
    if (own.currency && own.currency !== task.currency) return { cardIds, budget: spent, currency: task.currency, spent, own: true };
    const remaining = Math.max(0, Math.min(own.budget - spent, task.budget === null ? Number.MAX_SAFE_INTEGER : task.budget - taskSpent));
    return { cardIds, budget: spent + remaining, currency: task.currency, spent, own: true };
  }

  /** An agent's own budget, checked after the task's: over it asks approval. */
  private async ownBudgetDecision(ctx: SpendCtx, amount: number, currency: string): Promise<SpendDecision | undefined> {
    const own = (await this.ownPolicy(ctx.taskId, ctx.participant));
    if (!own || own.budget === undefined || own.budget === null) return undefined;
    const label = participantLabel(ctx.participant!, taskAgentKeys(await this.store.getTask(ctx.taskId)));
    if (own.currency && own.currency !== currency)
      return { status: 'needs_approval', reason: `the ${label}'s ${own.currency.toUpperCase()} budget cannot count this ${currency.toUpperCase()} payment` };
    const spent = (await this.store.paymentSpent(ctx.taskId, false, currency, ctx.participant));
    if (spent + amount <= own.budget) return undefined;
    const code = currency.toUpperCase();
    const money = (minor: number) => `${formatMinorUnits(minor, code)} ${code}`;
    return { status: 'needs_approval', reason: `over the ${label}'s budget (${money(spent)} spent + ${money(amount)} > ${money(own.budget)})` };
  }

  /**
   * What is left of the card's ceiling: its cap minus everything already reserved
   * or charged on it. The cap is CUMULATIVE, so this has to be recounted at every
   * point that can commit spend — a per-request check passes independently for
   * each of several queued requests, and letting them all through is exactly the
   * breach the cap exists to prevent.
   *
   * A rail without its own ceiling can only run out of funds, never breach a cap,
   * so an oversized request there asks for a top-up rather than being denied.
   */
  private async remainingCap(provider: PaymentProvider, card: Card): Promise<number> {
    // A person's card: its cap is its owner's budget for it, on any rail.
    return provider.enforcesCardCap === false && card.scope !== 'user' ? Number.MAX_SAFE_INTEGER
      : Math.max(0, card.cap - (await this.store.cardPaymentSpent(card.id)));
  }

  /**
   * The cards a task's agent may pay with, in the order tavya picks them (wiki
   * features/personal-items § Resolution): a person's card chosen for the task,
   * the task's person's own, the project's, the organization's — and another
   * member's visible card only when nothing earlier fits, or when `named`.
   */
  async cards(ctx: SpendCtx, named?: string): Promise<Card[]> {
    return inResolutionOrder((await this.reachable(ctx)).map(({ card, tier }) => ({ item: card, tier, named: card.id === named })));
  }

  /** Every card a task reaches, whose each is (`list_payments`), in the order tavya picks them. */
  async describeCards(ctx: SpendCtx): Promise<Array<{ card: Card; owner: OwnerView }>> {
    const person = await this.store.taskPersonUserId(ctx.taskId);
    const reach = (await this.reachable(ctx)).map((entry, index) => ({ ...entry, index })).sort((a, b) => a.tier - b.tier || a.index - b.index);
    const out: Array<{ card: Card; owner: OwnerView }> = [];
    for (const { card } of reach) out.push({ card, owner: await cardOwnerView(this.store, card, person) });
    return out;
  }

  /** Whether `cardId` is one the task still reaches (its person's own, a member's shown one, or the organization's it may use). */
  private async reaches(ctx: SpendCtx, cardId: string): Promise<boolean> {
    return (await this.reachable(ctx)).some(({ card }) => card.id === cardId);
  }

  /** The organization a spend belongs to. */
  private async organizationOf(ctx: Pick<SpendCtx, 'organizationId' | 'projectId'>): Promise<string> {
    return ctx.organizationId ?? (await this.store.getProject(ctx.projectId))?.organizationId ?? 'org_personal';
  }

  /**
   * A person's card, as a spend of `ctx`'s task meets it: whose it is, and
   * whether this task pays without asking — the owner's own task when its
   * sharing allows its own tasks, someone it always lets — else every payment
   * asks the owner (or the Authorizer they chose), whatever the task's budget.
   */
  private async personalTerms(ctx: Pick<SpendCtx, 'taskId'>, card: Card): Promise<{ owner: string; allowed: boolean; reason: string } | undefined> {
    if (card.scope !== 'user' || !card.scopeId) return undefined;
    const owner = card.scopeId;
    const sharing = normalizeSharing(card.sharing);
    const person = await this.store.taskPersonUserId(ctx.taskId);
    const name = (await this.store.userDisplayName(owner)) ?? 'its owner';
    const reason = person === owner ? `${name} approves every payment on their card “${card.label}”, as they asked`
      : `${name} decides payments on their card “${card.label}”`;
    return { owner, allowed: sharingAllows(sharing, owner, person, 'use'), reason };
  }

  /** Whether `by` may approve a payment on `owner`'s card here: the owner,
   * while a member and their account open, or — when the card lets their
   * Authorizer decide — the Authorizer they chose for this organization. */
  private async personalDecides(card: Card, by: string, organizationId: string): Promise<boolean> {
    const owner = card.scopeId!;
    if (!(await this.store.hasOrganizationMembershipAsync(organizationId, owner))) return false;
    if (by === `user:${owner}`) return !(await this.store.kvGet(`account-closed:${owner}`));
    if (by.startsWith('avatar:') && normalizeSharing(card.sharing).decides === 'avatar')
      return (await personalAvatar(this.store, owner, organizationId))?.id === by.slice('avatar:'.length);
    return false;
  }

  /** A spend's result, saying whose card it is when a person's. */
  private async withOwner(result: SpendResult): Promise<SpendResult> {
    if (!result.cardId) return result;
    const card = (await this.store.getCard(result.cardId)) as Card | undefined;
    return card?.scope === 'user' && card.scopeId ? { ...result, ownerUserId: card.scopeId } : result;
  }

  private async reachable(ctx: SpendCtx): Promise<Array<{ card: Card; tier: ResolutionTier }>> {
    return (await this.verdicts(ctx)).flatMap(({ card, tier }) => tier === undefined ? [] : [{ card, tier }]);
  }

  /**
   * Every card a task's agent could be meant to pay with, and whether it can:
   * its order (`tier`) when it can, else what keeps it out (`blocked`), naming
   * whose choice that is. A card passes every layer that narrows it: the
   * task's own cards, its agent's, those of every task it spends under (its
   * budget family's ancestors: a parent, the task whose agent created it, the
   * Authorizer it forks), and the authority of each of them (`use-card:`).
   * The one place reach is decided, so a refusal says what actually refused.
   */
  private async verdicts(ctx: SpendCtx): Promise<CardVerdict[]> {
    const organizationId = await this.organizationOf(ctx);
    const visible = (await this.store.listCards(ctx.projectId, ctx.organizationId))
      .filter((card) => card.status !== 'canceled' && card.status !== 'inactive') as Card[];
    const task = await this.store.getTask(ctx.taskId);
    const params = task?.params;
    const agent = participantAuthorization(params, ctx.participant);
    const storedCaps = (agent ?? params?._authorization as { capabilities?: string[] } | undefined)?.capabilities;
    const permissions = new PermissionRequests(this.store,
      ctx.organizationId ?? (await this.store.getProject(ctx.projectId))?.organizationId ?? 'org_personal');
    const approved = await permissions.extensionCaps(ctx.taskId);
    const liveCaps = storedCaps || approved.length ? [...(storedCaps ?? []), ...approved] : undefined;
    const own = ctx.capabilities && liveCaps ? attenuate(ctx.capabilities, liveCaps) : ctx.capabilities ?? liveCaps ?? [];
    // Each task it spends under, nearest first, with its cards and the authority left after it.
    const above: Array<{ task: { id: string; num?: number | null; title: string; projectId: string }; cardIds: string[]; scoped: string[] }> = [];
    let scoped = own;
    for (const ancestorId of (await this.store.paymentBudgetFamily(ctx.taskId)).ancestorIds) {
      const ancestor = await this.store.getTask(ancestorId);
      if (!ancestor) continue;
      scoped = attenuate(scoped, [
        ...((ancestor.params?._authorization as { capabilities?: string[] } | undefined)?.capabilities ?? []),
        ...await permissions.extensionCaps(ancestorId),
      ]);
      above.push({ task: { id: ancestor.id, num: ancestor.num, title: ancestor.title, projectId: ancestor.projectId },
        cardIds: (await resolvePaymentPolicy(this.store, ancestor.projectId, ancestor.id)).cardIds, scoped });
    }
    const ownCards = (await resolvePaymentPolicy(this.store, ctx.projectId, ctx.taskId)).cardIds;
    const taskCards = ownCards.filter((id) => above.every(({ cardIds }) => cardIds.includes(id)));
    const agentCards = agent?.paymentPolicy?.cardIds;
    const person = await this.store.taskPersonUserId(ctx.taskId);
    const named = (card: Card) => `“${card.label}”`;
    const ref = (t: { num?: number | null; id: string; title: string }) => `task #${t.num ?? t.id} (${JSON.stringify(t.title)})`;
    const labels = (ids: string[]) => ids.map((id) => visible.find((card) => card.id === id)).filter((card): card is Card => !!card).map(named);
    // What keeps a card out once it is the task's (or, for a person's card, shown to its person).
    const beyondTask = (card: Card): CardBlock | undefined => {
      if (agentCards && !agentCards.includes(card.id))
        return { kind: 'agent', reason: `${named(card)} is not one of the ${participantLabel(ctx.participant ?? MAIN_AGENT, taskAgentKeys(task))}'s own cards` };
      if (!allows(own, `use-card:${card.id}`)) return { kind: 'authority', reason: `this task's authority does not include paying with ${named(card)}` };
      for (const layer of above) if (!allows(layer.scoped, `use-card:${card.id}`))
        return { kind: 'ancestor-authority', by: layer.task, reason: `${ref(layer.task)}, which this task spends under, may not pay with ${named(card)}` };
      return undefined;
    };
    const verdicts: CardVerdict[] = visible.map((card) => {
      if (!ownCards.includes(card.id)) return { card, blocked: { kind: 'task', reason: `${named(card)} is not one of this task's cards` } };
      const limiting = card.scope === 'user' ? undefined : above.find(({ cardIds }) => !cardIds.includes(card.id));
      if (limiting) {
        const allowed = labels(limiting.cardIds);
        return { card, blocked: { kind: 'ancestor-cards', by: limiting.task,
          reason: `${ref(limiting.task)}, which this task spends under, allows ${allowed.length ? `only ${allowed.join(', ')}` : 'no cards'}: add ${named(card)} to its cards too` } };
      }
      const blocked = beyondTask(card);
      return blocked ? { card, blocked }
        : { card, tier: resolutionTier({ ownerProjectId: card.scope === 'project' ? card.scopeId : undefined }, { chosen: false, personUserId: person }) };
    });
    // People's own cards: of members of this organization, now, shown to this
    // task's person. A task's (or project's) card selection is a choice among
    // the organization's cards; a person's card is chosen by naming it there.
    if (!person) return verdicts;
    const members = (await this.store.listOrganizationMemberships(organizationId)).map((member) => member.userId);
    for (const card of (await this.store.listPersonalCards(members)) as Card[]) {
      if (!sharingShows(normalizeSharing(card.sharing), card.scopeId!, person)) continue;
      const blocked = beyondTask(card);
      verdicts.push(blocked ? { card, blocked }
        : { card, tier: resolutionTier({ ownerUserId: card.scopeId }, { chosen: taskCards.includes(card.id), personUserId: person }) });
    }
    return verdicts;
  }

  /**
   * Cards this task's own Authorization → cards chose that it still cannot pay
   * with, each saying what excludes it (usually a task it spends under that
   * limits its cards): a choice that would otherwise do nothing, silently.
   */
  async excludedCards(ctx: SpendCtx): Promise<Array<{ card: Card; blocked: CardBlock }>> {
    return (await this.verdicts(ctx)).flatMap(({ card, blocked }) => blocked && blocked.kind !== 'task' ? [{ card, blocked }] : []);
  }

  /** Why the task cannot pay with this card (by id, or by name), when it cannot. */
  private async refusal(ctx: SpendCtx, match: { cardId?: string; cardName?: string }): Promise<string | undefined> {
    const name = match.cardName?.trim().toLowerCase();
    const found = (await this.verdicts(ctx)).filter(({ card }) => match.cardId ? card.id === match.cardId : card.label.trim().toLowerCase() === name);
    return found.length === 1 ? found[0]!.blocked?.reason : undefined;
  }

  async claimFill(ctx: SpendCtx, requestId: string): Promise<{ request: any; domain: string }> {
    return this.store.paymentTransaction(async () => {
      const request = await this.store.getPaymentSpendRequest(requestId);
      if (!request || request.taskId !== ctx.taskId || request.projectId !== ctx.projectId
        || !['authorized', 'settled'].includes(request.status)
        // expiresAt is 30 minutes from when it became usable: its grant, or its
        // approval however late that came (#1456), never from when it was asked.
        || request.expiresAt <= Date.now()
        || (request.participant ?? MAIN_AGENT) !== (ctx.participant ?? MAIN_AGENT))
        throw new Error('payment request is not an active reservation for this task');
      if (!(await this.reaches(ctx, request.cardId)))
        throw new Error('card is no longer selected for this task');
      let domain = '';
      try {
        const raw = String(request.merchant ?? '');
        const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
        if (url.protocol === 'https:' && !url.username && !url.password) domain = url.hostname;
      } catch {}
      if (!getDomain(domain, { allowPrivateDomains: true }))
        throw new Error('request_spend merchant must be a checkout domain, not a public suffix');
      const key = `payment-fill:${request.id}`;
      const attempts = Number(await this.store.kvGet(key) ?? 0);
      if (!Number.isSafeInteger(attempts) || attempts >= 3) throw new Error('payment fill attempt limit reached');
      await this.store.kvSet(key, String(attempts + 1));
      return { request, domain };
    });
  }

  private async existing(ctx: SpendCtx, args: SpendArgs): Promise<any> {
    return (await this.store.listPaymentSpendRequests({ taskId: ctx.taskId })).find((request) =>
      ['authorizing', 'pending_approval', 'needs_funding', 'authorized', 'consumed', 'settled'].includes(request.status)
      && (['authorizing', 'pending_approval', 'needs_funding'].includes(request.status) || request.expiresAt > Date.now())
      && request.amount === args.amount
      && (request.participant ?? MAIN_AGENT) === (ctx.participant ?? MAIN_AGENT)
      && (!args.cardId || request.cardId === args.cardId)
      && (request.merchant ?? undefined) === args.merchant
      && (request.why ?? undefined) === args.why);
  }

  private result(request: any): SpendResult {
    const status: SpendStatus = ['pending_approval', 'authorizing'].includes(request.status) ? 'needs_approval'
      : ['authorized', 'consumed', 'settled'].includes(request.status) ? 'granted'
        : request.status === 'needs_funding' ? 'needs_funding' : 'denied';
    return { status, reason: request.reason ?? undefined, shortfall: request.shortfall ?? undefined,
      cardId: request.cardId ?? undefined, requestId: request.id, ...(request.currency ? { currency: String(request.currency).toLowerCase() } : {}),
      transactionId: request.providerAuthorizationId ?? undefined };
  }

  /** Decide and durably record a spend. Stripe grants are short-lived
   * authorization reservations consumed by its real-time webhook; local grants
   * settle immediately. */
  async request(ctx: SpendCtx, args: SpendArgs): Promise<SpendResult> {
    if (!Number.isSafeInteger(args.amount) || args.amount <= 0)
      return { status: 'denied', reason: 'amount must be a positive whole number in the smallest unit of the card currency' };
    // A merchant is where the card is typed: its checkout's domain, never prose
    // (it is shown to whoever decides, and an agent chooses it).
    if (args.merchant !== undefined && !checkoutMerchant(args.merchant))
      return { status: 'denied', reason: 'merchant must be the checkout’s domain (e.g. shop.example.com) or its https URL' };
    if (args.cardName) {
      // A name shared by cards of different owners means the first in the
      // order tavya picks (the task's person's own before the organization's).
      const matches = (await this.reachable(ctx)).filter(({ card }) => card.label.trim().toLowerCase() === args.cardName!.trim().toLowerCase());
      const first = Math.min(...matches.map(({ tier }) => tier));
      const best = matches.filter(({ tier }) => tier === first);
      if (best.length !== 1 || (args.cardId && args.cardId !== best[0]!.card.id))
        return { status: 'denied', reason: (!matches.length && await this.refusal(ctx, { cardName: args.cardName }))
          || 'Card name must identify one permitted card' };
      args = { ...args, cardId: best[0]!.card.id };
    }
    const duplicate = (await this.existing(ctx, args));
    if (duplicate) {
      if (duplicate.cardId && !(await this.reaches(ctx, duplicate.cardId)))
        return { status: 'denied', reason: 'card is no longer selected for this task', requestId: duplicate.id };
      return this.withOwner(this.result(duplicate));
    }
    const organizationId = await this.organizationOf(ctx);
    const visibleCards = (await this.cards(ctx, args.cardId));
    const card = args.cardId
      ? visibleCards.find((candidate) => candidate.id === args.cardId)
      : visibleCards[0];
    if (!card && args.cardId) return { status: 'denied', reason: (await this.refusal(ctx, { cardId: args.cardId }))
      ?? 'the requested card is not available to this task' };
    if (!card) {
      // Recorded in the budget's currency: only a card in it can pay this later.
      const { currency } = await this.policy(ctx.projectId, ctx.taskId);
      const reason = 'choose a card for this task';
      const pending = (await this.store.createPaymentSpendRequest({ organizationId, projectId: ctx.projectId,
        taskId: ctx.taskId, amount: args.amount, currency, merchant: args.merchant, why: args.why,
        status: 'needs_funding', reason, shortfall: args.amount, participant: ctx.participant }));
      return this.result(pending);
    }
    const provider = this.provider(card);
    const refreshed = await provider.getCard(card.id) ?? card;
    const personal = await this.personalTerms(ctx, refreshed);
    const reserved = (await this.store.paymentTransaction(async () => {
      if (!(await this.reaches(ctx, card.id)))
        return { request: { status: 'denied', reason: 'card is no longer selected for this task' }, created: false };
      const duplicate = (await this.existing(ctx, args));
      if (duplicate) return { request: duplicate, created: false };
      const { budget, currency } = (await this.policy(ctx.projectId, ctx.taskId));
      // A budget is an amount of one currency (AU-36); spend on a card in
      // another cannot be counted against it without a rate, so it asks.
      const comparable = budget === null || cardCurrency(refreshed) === currency;
      const evaluated = evaluateSpend({ amount: args.amount, allowance: comparable ? budget ?? undefined : undefined, currency,
        spent: (await this.spent(ctx.taskId, currency)), available: refreshed.available,
        hardCap: (await this.remainingCap(provider, refreshed)), merchant: args.merchant,
        merchantLock: refreshed.merchantLock });
      const taskDecision: SpendDecision = comparable || evaluated.status === 'denied' ? evaluated : { status: 'needs_approval',
        reason: `a ${cardCurrency(refreshed).toUpperCase()} card cannot be counted against this ${currency.toUpperCase()} budget` };
      const budgeted: SpendDecision = taskDecision.status === 'granted' || taskDecision.status === 'needs_funding'
        ? (await this.ownBudgetDecision(ctx, args.amount, cardCurrency(refreshed))) ?? taskDecision : taskDecision;
      // A person's card: past its cap is past its owner's budget for it; within
      // it, a task they do not let pay asks them for every payment.
      const decision: SpendDecision = !personal ? budgeted
        : budgeted.status === 'denied' && budgeted.reason === 'exceeds the card hard cap'
          ? { status: 'denied', reason: await capReason(this.store, refreshed, await this.remainingCap(provider, refreshed)) }
          : !personal.allowed && budgeted.status !== 'denied' ? { status: 'needs_approval', reason: personal.reason } : budgeted;
      const status = decision.status === 'granted'
        ? provider.authorizationMode === 'webhook' ? 'authorized' : 'authorizing'
        : decision.status === 'needs_approval' ? 'pending_approval' : decision.status;
      const request = (await this.store.createPaymentSpendRequest({ organizationId, projectId: ctx.projectId,
        taskId: ctx.taskId, cardId: card.id, amount: args.amount, currency: card.currency,
        merchant: args.merchant, why: args.why, status, reason: decision.reason, shortfall: decision.shortfall,
        participant: ctx.participant }));
      return { request, created: true };
    }));
    const pending = reserved.request;
    if (!reserved.created || pending.status !== 'authorizing') {
      const fundingUrl = pending.status === 'needs_funding' && !personal ? (await provider.balance(organizationId)).fundingUrl : undefined;
      return this.withOwner({ ...this.result(pending), ...(fundingUrl ? { fundingUrl } : {}) });
    }
    return this.withOwner(await this.authorizeImmediate(provider, pending));
  }

  /** Immediate rails debit local card state. Keep that debit and settlement
   * atomic so expiry cannot release the allowance while a charge is applying. */
  private async authorizeImmediate(provider: PaymentProvider, request: any, resolvedBy?: string): Promise<SpendResult> {
    const expired = new Error('payment reservation expired during authorization');
    try {
      return await this.store.paymentTransaction(async () => {
        await this.store.expirePaymentSpendRequests();
        const current = await this.store.getPaymentSpendRequest(request.id);
        if (current.status !== 'authorizing') return this.result(current);
        const auth = await provider.authorize(current.cardId, current.amount, current.merchant ?? undefined);
        if (current.expiresAt <= Date.now()) throw expired;
        if (!auth.ok) return this.result(await this.store.updatePaymentSpendRequest(current.id, {
          status: 'needs_funding', reason: auth.reason ?? 'authorization declined', shortfall: current.amount, resolvedBy,
        }));
        await this.store.upsertPaymentTransaction({ organizationId: current.organizationId, projectId: current.projectId,
          taskId: current.taskId, cardId: current.cardId, spendRequestId: current.id, provider: provider.name,
          providerId: auth.transactionId!, kind: 'transaction', status: 'settled',
          amount: current.amount, currency: current.currency, merchant: current.merchant });
        return this.result(await this.store.updatePaymentSpendRequest(current.id, {
          status: 'settled', providerAuthorizationId: auth.transactionId,
          ...(resolvedBy ? { reason: 'approved', resolvedBy } : {}),
        }));
      });
    } catch (error) {
      if (error !== expired) throw error;
      // The failed transaction rolled back the local debit. Expire and audit
      // the reservation separately so it stays released after the rollback.
      await this.store.expirePaymentSpendRequests();
      return this.result(await this.store.getPaymentSpendRequest(request.id));
    }
  }

  /**
   * A granted payment that was never charged — the merchant declined, 3-D
   * Secure failed, the checkout was abandoned — on a rail whose charge tavya
   * records itself (an immediate rail: its own cards, a person's card): the
   * reservation is released (`reversed`), so it no longer counts against the
   * task's budget, its family's or the card's limit, and its fill is closed.
   *
   * `byRequester`: the task's own agent says so. It may only for a card never
   * typed into a checkout (no fill claimed), since then nothing can have been
   * charged; once typed, only the bank knows, and a person who manages the
   * task's payments releases it (the caller checks that authority).
   */
  async release(requestId: string, opts: { by: string; reason: string; byRequester?: boolean }): Promise<{ id: string; status: string; reason: string; amount: number; currency: string; taskId: string }> {
    const reason = String(opts.reason ?? '').trim().slice(0, 500);
    if (!reason) throw new ValidationError('Say why it was not charged (e.g. "3-D Secure failed").');
    const request = await this.store.getPaymentSpendRequest(requestId);
    if (!request) throw new ValidationError('no such payment request');
    if (request.status !== 'settled') {
      if (request.status === 'reversed') return request;
      throw new ValidationError(['pending_approval', 'needs_funding', 'authorizing'].includes(request.status)
        ? 'It was never granted: withdraw it instead.' : `A ${request.status} payment cannot be released.`);
    }
    const card = request.cardId ? (await this.store.getCard(request.cardId)) as Card | undefined : undefined;
    const provider = card ? this.provider(card) : undefined;
    if (!card || !provider || provider.authorizationMode !== 'immediate' || !provider.restore)
      throw new ValidationError('Its card’s provider reports declines and refunds itself.');
    if (opts.byRequester && Number(await this.store.kvGet(`payment-fill:${request.id}`) ?? 0) > 0)
      throw new CapabilityError(`Its card was typed into ${request.merchant ?? 'the checkout'}, so only the bank knows whether it was charged: `
        + 'ask a person who manages this task’s payments to release it (Settings → Payments → Payment activity → Not charged).');
    const released = await this.store.paymentTransaction(async () => {
      const current = await this.store.getPaymentSpendRequest(request.id);
      if (current.status !== 'settled') return current;
      await provider.restore!(card.id, current.amount);
      if (current.providerAuthorizationId) await this.store.upsertPaymentTransaction({ organizationId: current.organizationId,
        projectId: current.projectId, taskId: current.taskId, cardId: current.cardId, spendRequestId: current.id,
        provider: provider.name, providerId: current.providerAuthorizationId, kind: 'transaction', status: 'reversed',
        amount: current.amount, currency: current.currency, merchant: current.merchant });
      return this.store.updatePaymentSpendRequest(current.id, { status: 'reversed', reason: `Not charged: ${reason}`, resolvedBy: opts.by });
    });
    await this.store.appendEvent({ taskId: request.taskId, type: 'spend.released', ts: Date.now(),
      payload: { requestId: request.id, amount: request.amount, currency: request.currency, reason, by: opts.by } });
    return released;
  }

  /** Re-evaluate the oldest requests first; later requests cannot jump the queue. */
  async reconcileTask(ctx: SpendCtx): Promise<SpendResult[]> {
    const results: SpendResult[] = [];
    const pending = (await this.store.listPaymentSpendRequests({ taskId: ctx.taskId }))
      .filter(r => r.status === 'pending_approval').reverse();
    for (const request of pending) {
      const policy = (await this.policy(ctx.projectId, ctx.taskId));
      if (!withinBudget(policy, request, await this.spent(ctx.taskId, policy.currency))) break;
      const requester = { ...ctx, participant: request.participant ?? undefined };
      // Waiting on a person's say, not on the budget: it holds nothing up.
      const card = request.cardId ? (await this.store.getCard(request.cardId)) as Card | undefined : undefined;
      if (card && !((await this.personalTerms(ctx, card))?.allowed ?? true)) continue;
      if (await this.ownBudgetDecision(requester, request.amount, cardCurrency(request))) break;
      if (!request.cardId || !(await this.reaches(requester, request.cardId))) break;
      const result = await this.approve(request.id, 'system:task-budget', true);
      results.push(result);
      if (result.status !== 'granted') break;
    }
    return results;
  }

  /** The card a waiting request is (or, made before any card, would be) paid with. */
  async cardFor(request: { cardId?: string | null; projectId: string; taskId: string; organizationId: string;
    participant?: string | null; currency?: string | null }): Promise<Card | undefined> {
    if (request.cardId) return (await this.store.getCard(request.cardId)) as Card | undefined;
    return (await this.cards({ projectId: request.projectId, taskId: request.taskId, organizationId: request.organizationId,
      participant: request.participant ?? undefined })).find((candidate) => cardCurrency(candidate) === cardCurrency(request));
  }

  /**
   * A request made before any card, that a person's card would pay: bind it
   * to that card, waiting on its owner (who alone decides it, and is asked).
   * Returns the card it is bound to; nothing for an organization's card.
   */
  async bindPersonalCard(requestId: string): Promise<Card | undefined> {
    const request = await this.store.getPaymentSpendRequest(requestId);
    if (!request || request.cardId || !['pending_approval', 'needs_funding'].includes(request.status)) return undefined;
    const card = await this.cardFor(request);
    const personal = card ? await this.personalTerms(request, card) : undefined;
    if (!card || !personal) return undefined;
    return this.store.paymentTransaction(async () => {
      const current = await this.store.getPaymentSpendRequest(requestId);
      if (!current || current.cardId || !['pending_approval', 'needs_funding'].includes(current.status)) return undefined;
      await this.store.setPaymentSpendRequestCard(requestId, card.id, cardCurrency(card));
      await this.store.updatePaymentSpendRequest(requestId, { status: 'pending_approval', reason: personal.reason, shortfall: 0 });
      return card;
    });
  }

  /**
   * A waiting request on a person's card its task no longer reaches — its
   * owner left the organization, or stopped sharing it: denied, saying why,
   * and its ask leaves the owner's inbox (`spend.approval-resolved`).
   * Nothing for a card still in reach, or a request already decided.
   */
  async retireUnreachable(request: { id: string; taskId: string; projectId: string; organizationId: string; participant?: string | null },
    card: Card): Promise<SpendResult | undefined> {
    if (card.scope !== 'user' || !card.scopeId) return undefined;
    const ctx = { projectId: request.projectId, taskId: request.taskId, organizationId: request.organizationId, participant: request.participant ?? undefined };
    if (await this.reaches(ctx, card.id)) return undefined;
    const name = (await this.store.userDisplayName(card.scopeId)) ?? 'Its owner';
    const reason = (await this.store.hasOrganizationMembershipAsync(request.organizationId, card.scopeId))
      ? `${possessive(name)} “${card.label}” is no longer available to this task` : `${name} is no longer in this organization`;
    const denied = await this.store.paymentTransaction(async () => {
      const current = await this.store.getPaymentSpendRequest(request.id);
      if (!current || !['pending_approval', 'needs_funding'].includes(current.status)) return undefined;
      return this.store.updatePaymentSpendRequest(request.id, { status: 'denied', reason, resolvedBy: 'system:card-unavailable' });
    });
    if (!denied) return undefined;
    await this.store.appendEvent({ taskId: request.taskId, type: 'spend.approval-resolved', ts: Date.now(),
      payload: { requestId: request.id, status: 'denied', reason, ownerUserId: card.scopeId } });
    return this.withOwner(this.result(denied));
  }

  /** Approve a waiting spend as `resolvedBy`. On a person's card only its
   * owner (or the Authorizer they chose for it) approves — anyone else is refused
   * with a CapabilityError — and `always` lets the asking task's person pay
   * with it without asking from now on, within their tasks' budgets. */
  async approve(requestId: string, resolvedBy: string, onlyWithinBudget = false, opts: { always?: boolean;
    /** Whose approval budget it draws on, when not `resolvedBy` (an Authorizer's fork decides as `avatar:<id>`). */
    approver?: string;
    /** "Approve all I hold": only within a budget someone set, and never past it, Owners too. */
    automatic?: boolean } = {}): Promise<SpendResult> {
    const request = (await this.store.getPaymentSpendRequest(requestId));
    if (!request) return { status: 'denied', reason: 'spend request not found' };
    if (!['pending_approval', 'needs_funding'].includes(request.status)) return this.result(request);
    // Spend belongs to the task that asked for it (AU-35); an ended task's
    // request is retired, not charged to a card nobody will use. Checked
    // again inside the claim, since the task can end while the rail answers.
    const ended = async () => {
      const task = await this.store.getTask(request.taskId);
      return !task || ['done', 'failed', 'cancelled'].includes(task.lastView?.status ?? '');
    };
    // A refusal decided outside the claim applies only while the request is
    // still waiting: a concurrent approval may have authorized or settled it.
    const refuse = (reason: string) => this.store.paymentTransaction(async () => {
      const current = (await this.store.getPaymentSpendRequest(requestId))!;
      return ['pending_approval', 'needs_funding'].includes(current.status)
        ? this.store.updatePaymentSpendRequest(request.id, { status: 'denied', reason, resolvedBy }) : current;
    });
    if (await ended()) return this.result(await refuse('the task has ended'));
    // A request made before any card was chosen is in its budget's currency;
    // only a card in that currency can pay it.
    const card = request.cardId
      ? (await this.store.getCard(request.cardId)) as Card | undefined
      : (await this.cards({
        projectId: request.projectId,
        taskId: request.taskId,
        organizationId: request.organizationId,
        participant: request.participant ?? undefined,
      })).find(candidate => cardCurrency(candidate) === cardCurrency(request));
    if (!card && !request.cardId) {
      const reason = `choose a ${cardCurrency(request).toUpperCase()} card for this task`;
      return this.result(await this.store.paymentTransaction(async () => {
        const current = (await this.store.getPaymentSpendRequest(requestId))!;
        return ['pending_approval', 'needs_funding'].includes(current.status)
          ? this.store.updatePaymentSpendRequest(request.id, { reason }) : current;
      }));
    }
    // A person's card out of this task's reach now (its owner left, or no
    // longer shares it): what waits on it is over, and leaves their inbox.
    const gone = card ? await this.retireUnreachable(request, card) : undefined;
    if (gone) return gone;
    if (card && !(await this.reaches({ projectId: request.projectId, taskId: request.taskId, organizationId: request.organizationId,
      participant: request.participant ?? undefined }, card.id)))
      return { status: 'denied', reason: 'card is no longer selected for this task', requestId };
    if (!card) return this.result(await refuse('card no longer exists'));
    const personal = await this.personalTerms(request, card);
    if (personal) {
      // Within the task's budget, a task its owner lets pay is released by the
      // budget; anything else on it is the owner's to approve, never authority's.
      if (onlyWithinBudget && !personal.allowed) return this.result(request);
      if (!(onlyWithinBudget && resolvedBy === 'system:task-budget') && !(await this.personalDecides(card, resolvedBy, request.organizationId)))
        throw new CapabilityError(await ownerOnlyText(this.store, personal.owner, card.label, 'payments on'));
    }
    if (!request.cardId) (await this.store.setPaymentSpendRequestCard(request.id, card.id, cardCurrency(card)));
    const provider = this.provider(card);
    const refreshed = await provider.getCard(card.id) ?? card;
    let wonClaim = false;
    let short: ApprovalShortfall | undefined;
    const claimed = (await this.store.paymentTransaction(async () => {
      wonClaim = false; // per attempt: a deadlocked transaction re-runs this callback
      short = undefined;
      const current = (await this.store.getPaymentSpendRequest(requestId))!;
      if (!['pending_approval', 'needs_funding'].includes(current.status)) return current;
      if (await ended())
        return (await this.store.updatePaymentSpendRequest(request.id, { status: 'denied', reason: 'the task has ended', resolvedBy }));
      const policy = (await this.policy(request.projectId, request.taskId));
      if (onlyWithinBudget && !withinBudget(policy, current, await this.spent(request.taskId, policy.currency))) return current;
      const requester = { projectId: request.projectId, taskId: request.taskId, participant: request.participant ?? undefined };
      if (onlyWithinBudget && (await this.ownBudgetDecision(requester, request.amount, cardCurrency(request)))) return current;
      if (!(await this.reaches(requester, card.id))) return current;
      if (refreshed.status === 'canceled' || refreshed.status === 'inactive')
        return (await this.store.updatePaymentSpendRequest(request.id,
          { status: 'denied', reason: 'card is not active', resolvedBy }));
      // Re-count the ceiling here. Everything else queued while this request waited
      // for a human has been charged in the meantime, and on a webhook rail approval
      // is the LAST place a cap breach can be caught: it never calls `authorize()`.
      const left = await this.remainingCap(provider, refreshed);
      if (request.amount > left) {
        return (await this.store.updatePaymentSpendRequest(request.id,
          { status: 'denied', reason: personal ? await capReason(this.store, refreshed, left) : 'exceeds the card hard cap', resolvedBy }));
      }
      if (refreshed.available < request.amount) {
        return (await this.store.updatePaymentSpendRequest(request.id, {
          status: 'needs_funding', reason: 'insufficient funds on the card',
          shortfall: request.amount - refreshed.available, resolvedBy,
        }));
      }
      // The approver's approval budget: checked and drawn here, under the
      // payment lock, so two approvals at once can't both spend what is left.
      const gate = await this.approvalGate(current, refreshed, opts.approver ?? resolvedBy, !!opts.automatic);
      if (gate.short) { short = gate.short; return current; }
      (await this.store.setPaymentSpendRequestDraw(request.id, gate.draw?.pool ?? null, gate.draw ? gate.draw.covered : null));
      if (provider.authorizationMode === 'webhook') {
        return (await this.store.updatePaymentSpendRequest(request.id,
          { status: 'authorized', reason: 'approved', shortfall: 0, resolvedBy, expiresAt: Date.now() + 30 * 60_000 }));
      }
      wonClaim = true;
      return (await this.store.updatePaymentSpendRequest(request.id, { status: 'authorizing', resolvedBy, expiresAt: Date.now() + 30 * 60_000 }));
    }));
    if (short) return this.withOwner({ ...this.result(claimed), status: 'needs_approval', shortfall: short.shortfall, approvalShort: short });
    const outcome = wonClaim ? await this.authorizeImmediate(provider, claimed, resolvedBy) : this.result(claimed);
    if (personal && opts.always && outcome.status === 'granted') {
      const person = await this.store.taskPersonUserId(request.taskId);
      // Read again where it is written: what its owner changed meanwhile stays;
      // only this person's entry (their own task: ownTasks) changes.
      if (person) await this.store.paymentTransaction(async () => {
        const now = (await this.store.getCard(card.id)) as Card | undefined;
        if (now) (await this.store.updateCard(card.id, { sharing: sharingAlwaysFor(normalizeSharing(now.sharing), personal.owner, person, 'use') }));
      });
    }
    return this.withOwner(outcome);
  }

  // ── approval budgets (wiki features/approval-budgets) ──────────────────────

  /** What of `request` its requester's own budgets cover: the task's (with its family's) and its agent's own. */
  async requesterCovers(request: { projectId: string; taskId: string; amount: number; currency?: string | null; participant?: string | null }): Promise<number> {
    const currency = cardCurrency(request);
    const policy = await this.policy(request.projectId, request.taskId);
    let room = policy.budget === null ? Number.MAX_SAFE_INTEGER : policy.currency !== currency ? 0
      : Math.max(0, policy.budget - (await this.spent(request.taskId, policy.currency)));
    const own = await this.ownPolicy(request.taskId, request.participant ?? undefined);
    if (own && own.budget !== undefined && own.budget !== null) {
      room = Math.min(room, own.currency && own.currency !== currency ? 0
        : Math.max(0, own.budget - (await this.store.paymentSpent(request.taskId, false, currency, request.participant ?? undefined))));
    }
    return Math.min(request.amount, room);
  }

  /** Whether `approver` is the money's owner here: a person's own card's owner on it, or an Owner of the organization. */
  async approvalExempt(approver: string, organizationId: string, card?: Pick<Card, 'scope' | 'scopeId'>): Promise<boolean> {
    if (!/^user:[^:]+$/.test(approver)) return false;
    const userId = approver.slice('user:'.length);
    if (card?.scope === 'user' && card.scopeId === userId) return true;
    return (await this.store.organizationMembership(organizationId, userId))?.role === 'owner';
  }

  /** The organization's budget currency: what a person's new pool counts. */
  async organizationCurrency(organizationId: string): Promise<string> {
    const settings = ((await this.store.getSettings(`organization:${organizationId}`, 'payments')) ?? {}) as { currency?: unknown };
    return typeof settings.currency === 'string' && /^[a-z]{3}$/i.test(settings.currency) ? settings.currency.toLowerCase() : 'usd';
  }

  /** A pool now: what is left of it, what that is measured against, and when it was last topped up. */
  async poolState(organizationId: string, pool: string): Promise<PoolState> {
    const row = await this.store.getApprovalBudget(organizationId, pool);
    const stamp = row ? { toppedUpAt: row.toppedUpAt, ...(row.toppedUpBy ? { toppedUpBy: row.toppedUpBy } : {}) } : {};
    if (pool.startsWith('user:')) {
      const exempt = await this.approvalExempt(pool, organizationId);
      if (!row || row.granted === null)
        return { pool, left: null, original: 0, currency: row?.currency ?? (await this.organizationCurrency(organizationId)), explicit: false, ...(exempt ? { exempt } : {}) };
      const drawn = await this.store.approvalDraws([pool], { organizationId, currency: row.currency });
      return { pool, left: Math.max(0, row.granted - drawn), original: row.original, currency: row.currency, explicit: true, ...stamp, ...(exempt ? { exempt } : {}) };
    }
    const taskId = pool.slice('task:'.length);
    const task = await this.store.getTask(taskId);
    if (!task) return { pool, left: 0, original: 0, currency: 'usd', explicit: true };
    const policy = await this.policy(task.projectId, taskId);
    if (policy.budget === null) return { pool, left: null, original: 0, currency: policy.currency, explicit: false };
    const left = Math.max(0, policy.budget - (await this.spent(taskId, policy.currency)));
    return { pool, left, original: row?.original ?? policy.budget, currency: policy.currency, explicit: true,
      ...(row ? stamp : { toppedUpAt: task.createdAt }) };
  }

  /**
   * Whether `approver` may approve `request` from its approval budget, and
   * what that draws: the part beyond the requester's own budget (all of it for
   * its own family's request, which its budget already counts). Nothing beyond
   * the requester's budget, tavya, an unlimited person, or the money's owner
   * clicking: nothing drawn. Automatic approval needs a budget someone set.
   */
  private async approvalGate(request: any, card: Card, approver: string, automatic: boolean)
    : Promise<{ short?: ApprovalShortfall; draw?: { pool: string; covered: number } }> {
    const pool = approvalPool(approver);
    if (!pool) return {};
    const covered = await this.requesterCovers(request);
    if (request.amount - covered <= 0) return {};
    if (!automatic && (await this.approvalExempt(approver, request.organizationId, card))) return {};
    const state = await this.poolState(request.organizationId, pool);
    const currency = cardCurrency(request);
    const inFamily = pool.startsWith('task:') && (await this.store.paymentBudgetFamily(pool.slice('task:'.length))).taskIds.includes(request.taskId);
    const cost = inFamily ? request.amount : request.amount - covered;
    const shortOf = (left: number, why?: ApprovalShortfall['why']): { short: ApprovalShortfall } =>
      ({ short: { approver, pool, left, cost, shortfall: Math.max(0, cost - left), currency: why === 'currency' ? state.currency : currency, ...(why ? { why } : {}) } });
    if (automatic && (!state.explicit || state.left === null)) return shortOf(0, 'no-budget');
    if (state.left === null) return {};
    if (state.currency !== currency) return shortOf(0, 'currency');
    if (state.left < cost) return shortOf(state.left);
    return { draw: { pool, covered } };
  }

  /**
   * Take `amount` from `giver`'s pool to give `target` (wiki features/approval-budgets
   * § Top-ups): delegation never exceeds what the giver holds. An unlimited giver,
   * or the money's owner, gives without a pool; an agent giving to its own
   * family gives what its budget already counts. Refuses with what is left.
   */
  private async giveFrom(organizationId: string, giver: string, amount: number, currency: string, target: string, dryRun = false): Promise<void> {
    const pool = approvalPool(giver);
    if (!pool) return;
    // The money's owner gives freely, and may set their own budget (it limits only what is approved for them automatically).
    if (await this.approvalExempt(giver, organizationId)) return;
    if (pool === approvalPool(target)) throw new ValidationError('You can’t top up your own approval budget.');
    const state = await this.poolState(organizationId, pool);
    if (state.left === null) return;
    const targetPool = approvalPool(target)!;
    if (pool.startsWith('task:') && targetPool.startsWith('task:')
      && (await this.store.paymentBudgetFamily(pool.slice(5))).taskIds.includes(targetPool.slice(5))) return;
    if (state.currency !== currency) throw new ValidationError(`Your approval budget is in ${state.currency.toUpperCase()}; this is ${currency.toUpperCase()}.`);
    if (state.left < amount) throw new ValidationError(`You have ${formatMinorUnits(state.left, currency.toUpperCase())} ${currency.toUpperCase()} left to give.`);
    if (dryRun) return;
    await this.addToPool(organizationId, pool, -amount, state);
    await this.store.appendApprovalLedger({ organizationId, principal: pool, kind: 'give', amount: -amount, currency, by: giver, counterpart: targetPool });
  }

  /** Add (or take, negative) `delta` to a limited pool, keeping what its colour is measured against. */
  private async addToPool(organizationId: string, pool: string, delta: number, state: PoolState): Promise<void> {
    const row = await this.store.getApprovalBudget(organizationId, pool);
    if (pool.startsWith('user:')) {
      await this.store.putApprovalBudget({ organizationId, principal: pool, currency: state.currency,
        granted: (row?.granted ?? 0) + delta, original: row?.original ?? state.original, toppedUpAt: row?.toppedUpAt ?? Date.now(),
        ...(row?.toppedUpBy ? { toppedUpBy: row.toppedUpBy } : {}) });
      return;
    }
    const task = (await this.store.getTask(pool.slice(5)))!;
    await this.store.patchTaskParams(task.id, { paymentPolicy: await this.raisedPolicy(task, delta) });
    if (!row) await this.store.putApprovalBudget({ organizationId, principal: pool, currency: state.currency, granted: null,
      original: state.original, toppedUpAt: state.toppedUpAt ?? Date.now() });
  }

  /** A task's own payment policy with its budget raised by `delta`. */
  private async raisedPolicy(task: { id: string; projectId: string; params?: any }, delta: number): Promise<PaymentPolicy> {
    const own = (task.params?.paymentPolicy ?? undefined) as PaymentPolicy | undefined;
    const resolved = await resolvePaymentPolicy(this.store, task.projectId, task.id);
    const base = own ?? resolved;
    const budget = (base.budget ?? 0) + delta;
    if (budget < 0) throw new ValidationError('That is more than its budget holds.');
    return { cardIds: base.cardIds ?? resolved.cardIds, currency: base.currency ?? resolved.currency, budget };
  }

  /**
   * Top up `target`'s approval budget by `amount` as `by` (who may is the
   * caller's to check: payment authority over the scope). From `by`'s own pool
   * when it has one. A person without a budget gets one of `amount`. Sets
   * the original the colour is measured against, and writes the audit trail.
   */
  async topUp(organizationId: string, target: string, amount: number, by: string): Promise<PoolState> {
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new ValidationError('amount must be a positive whole number in the smallest unit of the currency');
    const pool = approvalPool(target);
    if (!pool) throw new ValidationError(`${target} has no approval budget`);
    return this.store.paymentTransaction(async () => {
      const state = await this.poolState(organizationId, pool);
      if (pool.startsWith('task:') && state.left === null) throw new ValidationError('Its budget is unlimited.');
      await this.giveFrom(organizationId, by, amount, state.currency, target);
      const now = Date.now();
      if (pool.startsWith('user:')) {
        const drawn = await this.store.approvalDraws([pool], { organizationId, currency: state.currency });
        const left = (state.left ?? 0) + amount;
        await this.store.putApprovalBudget({ organizationId, principal: pool, currency: state.currency, granted: left + drawn,
          original: left, toppedUpAt: now, toppedUpBy: by });
      } else {
        const task = (await this.store.getTask(pool.slice(5)))!;
        await this.store.patchTaskParams(task.id, { paymentPolicy: await this.raisedPolicy(task, amount) });
        const after = await this.poolState(organizationId, pool);
        await this.store.putApprovalBudget({ organizationId, principal: pool, currency: after.currency, granted: null,
          original: after.left ?? 0, toppedUpAt: now, toppedUpBy: by });
      }
      const giverPool = approvalPool(by);
      await this.store.appendApprovalLedger({ organizationId, principal: pool, kind: state.explicit || pool.startsWith('task:') ? 'top-up' : 'set',
        amount, currency: state.currency, by, ...(giverPool && giverPool !== pool ? { counterpart: giverPool } : {}) });
      return this.poolState(organizationId, pool);
    });
  }

  /** A person's approval budget removed: unlimited again (agents' pools are their task budgets). */
  async removeBudget(organizationId: string, target: string, by: string): Promise<PoolState> {
    const pool = approvalPool(target);
    if (!pool?.startsWith('user:')) throw new ValidationError('Only a person’s approval budget can be removed; an agent’s is its task budget.');
    return this.store.paymentTransaction(async () => {
      const state = await this.poolState(organizationId, pool);
      if (state.explicit) {
        await this.store.deleteApprovalBudget(organizationId, pool);
        await this.store.appendApprovalLedger({ organizationId, principal: pool, kind: 'unlimited', amount: 0, currency: state.currency, by });
      }
      return this.poolState(organizationId, pool);
    });
  }

  /**
   * A task's budget edited (Parameters, a create's own policy): recorded on its
   * pool's trail as a top-up or take-back, and its colour measured from the new
   * amount. A raise by someone with a limited pool, of a task outside their
   * family, is given from that pool: otherwise raising the requester's budget
   * would get around the approver's.
   */
  async budgetEdited(organizationId: string, task: { id: string }, before: number | null, after: number | null,
    currency: string, by: string, apply: () => Promise<void>, opts: { dryRun?: boolean } = {}): Promise<void> {
    if (before === after) return opts.dryRun ? undefined : apply();
    const pool = `task:${task.id}`;
    return this.store.paymentTransaction(async () => {
      if (after === null && before !== null) {
        // Unlimited is a raise without end: only from someone who is unlimited themself.
        const giverPool = approvalPool(by);
        const giver = giverPool && giverPool !== pool && !(await this.approvalExempt(by, organizationId))
          ? await this.poolState(organizationId, giverPool) : undefined;
        const family = giverPool?.startsWith('task:') && (await this.store.paymentBudgetFamily(giverPool.slice(5))).taskIds.includes(task.id);
        if (giver && giver.left !== null && !family) throw new ValidationError('Your approval budget is limited, so you can’t make a budget unlimited.');
      } else if (before !== null && after !== null && after > before) await this.giveFrom(organizationId, by, after - before, currency, pool, opts.dryRun);
      if (opts.dryRun) return;
      await apply();
      const state = await this.poolState(organizationId, pool);
      await this.store.putApprovalBudget({ organizationId, principal: pool, currency, granted: null, original: state.left ?? 0,
        toppedUpAt: Date.now(), toppedUpBy: by });
      await this.store.appendApprovalLedger({ organizationId, principal: pool, kind: 'budget',
        amount: after === null || before === null ? 0 : after - before, currency, by, ...(after === null ? { note: 'unlimited' } : {}) });
    });
  }

  /** A pool's audit trail, newest first: top-ups, gives and budget edits, and each approval's draw and its refund. */
  async poolTrail(organizationId: string, pool: string): Promise<Array<{ at: number; kind: string; amount: number; currency: string;
    by?: string; counterpart?: string; requestId?: string; taskId?: string; status?: string; note?: string }>> {
    const ledger = (await this.store.approvalLedger(organizationId, pool)).map((entry) => ({ at: entry.createdAt, kind: entry.kind,
      amount: entry.amount, currency: entry.currency, ...(entry.by ? { by: entry.by } : {}),
      ...(entry.counterpart ? { counterpart: entry.counterpart } : {}), ...(entry.note ? { note: entry.note } : {}) }));
    const now = Date.now();
    const draws: Array<any> = [];
    for (const request of await this.store.approvalDrawRequests(organizationId, [pool])) {
      const drawn = Math.max(0, Number(request.amount) - Number(request.covered ?? 0));
      const base = { amount: -drawn, currency: String(request.currency), requestId: String(request.id), taskId: String(request.taskId),
        ...(request.resolvedBy ? { by: String(request.resolvedBy) } : {}), status: String(request.status) };
      draws.push({ ...base, at: Number(request.approvedAt ?? request.createdAt), kind: 'draw' });
      const status = String(request.status);
      const live = ['authorizing', 'consumed', 'settled'].includes(status) || (status === 'authorized' && Number(request.expiresAt) > now);
      if (!live && drawn > 0) draws.push({ ...base, amount: drawn, at: Number(request.updatedAt), kind: 'refund' });
    }
    return [...ledger, ...draws].sort((a, b) => b.at - a.at);
  }

  async deny(requestId: string, resolvedBy: string): Promise<SpendResult> {
    return (await this.store.paymentTransaction(async () => {
      const request = (await this.store.getPaymentSpendRequest(requestId));
      if (!request) return { status: 'denied', reason: 'spend request not found' };
      // Same terminal-status guard `approve` has, and for a sharper reason: money.
      // `paymentSpent`/`cardPaymentSpent` total only consumed/settled/live-authorized
      // rows, so flipping an already-settled request to `denied` erased it from the
      // task's allowance and the card's cap while the charge had already gone
      // through — the agent got that budget back and could spend it a second time,
      // and the transaction ledger disagreed with the allowance from then on.
      // A reviewer clicking Deny on a stale list is all it took.
      if (!['pending_approval', 'needs_funding'].includes(request.status)) return this.result(request);
      return this.result((await this.store.updatePaymentSpendRequest(request.id,
        { status: 'denied', reason: 'denied by reviewer', resolvedBy })));
    }));
  }

  /** Back-compatible test/helper entry point. */
  async settleApproved(ctx: SpendCtx, args: SpendArgs): Promise<SpendResult> {
    const existing = (await this.store.listPaymentSpendRequests({ taskId: ctx.taskId }))
      .find((request) => request.amount === args.amount && (!args.cardId || request.cardId === args.cardId)
        && ['pending_approval', 'needs_funding'].includes(request.status));
    if (existing) return this.approve(existing.id, 'system:settle');
    const first = await this.request(ctx, args);
    return first.requestId ? this.approve(first.requestId, 'system:settle') : first;
  }
}

/** `budget` is in minor units of `currency` (lowercase ISO 4217). */
export interface PaymentPolicy { cardIds: string[]; budget: number | null; currency: string }

const cardCurrency = (card: { currency?: string | null }) => (card.currency ?? 'usd').toLowerCase();

/** Whose a card is, as an agent (and the console) is told: the organization's,
 * a project's (by name), or a person's (by name; `you` for the task's own person). */
export async function cardOwnerView(store: Pick<Store, 'userDisplayName' | 'getProject'>, card: Pick<Card, 'scope' | 'scopeId'>,
  person?: string): Promise<OwnerView> {
  if (card.scope === 'user' && card.scopeId)
    return { kind: 'person', userId: card.scopeId, name: (await store.userDisplayName(card.scopeId)) ?? 'a member',
      ...(person === card.scopeId ? { you: true as const } : {}) };
  if (card.scope === 'project' && card.scopeId)
    return { kind: 'project', projectId: card.scopeId, name: (await store.getProject(card.scopeId))?.name ?? card.scopeId };
  return { kind: 'organization' };
}

/** Whether `merchant` names a checkout: a domain name ("shop.example.com") or an
 * http(s) URL of one, nothing else (no spaces, no prose). */
export function checkoutMerchant(merchant: string): boolean {
  const value = String(merchant).trim();
  if (!value || /\s/.test(value) || value.length > 2048) return false;
  let host = value;
  if (value.includes('://')) {
    try {
      const url = new URL(value);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return false;
      host = url.hostname;
    } catch { return false; }
  }
  return /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/i.test(host);
}

/** "over Abhimanyu’s limit on “Visa” (12.00 USD left)": a person's cap is their budget for the card. */
async function capReason(store: Pick<Store, 'userDisplayName'>, card: Card, left: number): Promise<string> {
  const name = (card.scopeId && (await store.userDisplayName(card.scopeId))) || 'its owner';
  const code = cardCurrency(card).toUpperCase();
  return `over ${possessive(name)} limit on “${card.label}” (${formatMinorUnits(left, code)} ${code} left)`;
}

/**
 * What an agent is told about its payments (#367 review item 14). Amounts are
 * the minor units request_spend takes, shown with their scale: read as
 * cents, a 1,000 JPY budget was "10.00" and the agent's amounts came out 100x
 * too large.
 */
export function paymentPromptContext(cards: Array<{ label: string; id: string; currency?: string | null; owner?: OwnerView }>,
  policy: PaymentPolicy | undefined, spent: number, budgetLabel = 'Task budget',
  excluded: Array<{ label: string; why: string }> = []): string {
  // Whose each card is: "you" (the person this task acts for), a person's name, a project's, or the organization's.
  const whose = (owner?: OwnerView) => !owner ? {} : { owner: owner.you ? 'you' : owner.kind === 'organization' ? 'organization' : `${owner.kind === 'project' ? 'project ' : ''}${owner.name ?? ''}`.trim() };
  if (!cards.length && !excluded.length) return '';
  const currency = (policy?.currency ?? 'usd').toUpperCase();
  const amount = (minor: number) => `${formatMinorUnits(minor, currency)} ${currency} (amount ${minor})`;
  const scales = [...new Set([currency, ...cards.map(card => cardCurrency(card).toUpperCase())])]
    .map(code => `1 ${code} = ${10 ** minorUnitDigits(code)}`).join('; ');
  return `\n\nPayment cards available to this task: ${JSON.stringify(cards.map(c => ({ name: c.label, id: c.id, currency: cardCurrency(c).toUpperCase(), ...whose(c.owner) })))}. `
    + `${budgetLabel}: ${policy?.budget == null ? 'unlimited' : amount(policy.budget)}. Spent/reserved: ${amount(spent)}. `
    + `request_spend amounts are in the card currency's smallest unit (${scales}). `
    + 'Use request_spend with card_name to choose a card. Follow the user’s restrictions on each card. Over-budget payments require approval.'
    + (cards.some((card) => card.owner?.kind === 'person' && !card.owner.you) ? ' Every payment with another person’s card asks that person first.' : '')
    + (excluded.length ? ` Chosen for this task but not usable: ${excluded.map(({ label, why }) => `“${label}” (${why})`).join('; ')}: tell the person who chose it.` : '')
    // Here, not in request_spend's description: a harness with a tool budget (Antigravity) drops tools past it.
    + ' A granted payment the merchant did not charge (declined, 3-D Secure failed, abandoned) counts as spent until released: '
    + 'POST /api/payments/requests/<request_id>/release {"reason": "…"} with platform_request, yours to do only while its card was never filled; '
    + 'after a fill, ask a person who manages this task’s payments to release it.';
}

/** Would this request keep the task inside a budget it can be counted against? */
function withinBudget(policy: PaymentPolicy, request: { amount: number; currency?: string | null }, spent: number): boolean {
  if (policy.budget === null) return true;
  return cardCurrency(request) === policy.currency && spent + request.amount <= policy.budget;
}

/** Defaults apply to new tasks; an explicit empty selection permits no cards. */
export async function resolvePaymentPolicy(store: Store, projectId: string, taskId?: string): Promise<PaymentPolicy> {
  const org = (await store.getProject(projectId))?.organizationId ?? 'org_personal';
  const g = ((await store.getSettings(`organization:${org}`, 'payments'))
    ?? (org === 'org_personal' ? (await store.getSettings('global', 'payments')) : undefined) ?? {}) as any;
  const p = ((await store.getSettings(projectId, 'payments')) ?? {}) as any;
  const task = taskId ? await store.getTask(taskId) : undefined;
  const t = (task?.params as any)?.paymentPolicy;
  // A sub-task without its own policy spends under its parent's (delegation.ts).
  if (!t && delegatedFromParent(task)) {
    const parent = await store.getTask(task.parentTaskId);
    if (parent) return resolvePaymentPolicy(store, parent.projectId, parent.id);
  }
  const layer = t ?? p;
  // The currency travels with whichever layer set the budget.
  const source = Object.hasOwn(layer, 'budget') || layer.allowance != null ? layer : g;
  const cards = (await store.listCards(projectId, org)).filter(c => c.status !== 'canceled');
  const cardIds: string[] = layer.cardIds ?? g.cardIds ?? cards.map(c => c.id);
  return { cardIds, budget: Object.hasOwn(source, 'budget') ? source.budget : source.allowance ?? 0,
    currency: typeof source.currency === 'string' ? source.currency.toLowerCase()
      : legacyBudgetCurrency(cards.filter(c => cardIds.includes(c.id))) };
}

/** A budget saved before AU-36 was a bare number, counted against whatever
 * cards the task used. When they all share a currency it was that one;
 * reading it as USD would turn their auto-approved spend into approvals. */
function legacyBudgetCurrency(cards: Array<{ currency?: string | null }>): string {
  const currencies = new Set(cards.map(cardCurrency));
  return currencies.size === 1 ? [...currencies][0]! : 'usd';
}

/**
 * A policy sent without a currency (an older console, an agent) keeps the
 * currency of the budget it replaces, so an unchanged default still reads as
 * unchanged and an amount is never silently reinterpreted.
 */
export function withPolicyCurrency(value: unknown, currency: string): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const p = value as Partial<PaymentPolicy>;
  return { ...p, currency: typeof p.currency === 'string' ? p.currency.toLowerCase() : currency };
}

/** Whether two policies grant the same: the same cards, budget and currency.
 * Not their JSON text: PostgreSQL's jsonb stores a task's keys reordered. */
export function samePaymentPolicy(a: unknown, b: unknown): boolean {
  const key = (value: unknown) => {
    const p = (value ?? {}) as Partial<PaymentPolicy>;
    return JSON.stringify([Array.isArray(p.cardIds) ? [...new Set(p.cardIds)].sort() : p.cardIds ?? null, p.budget ?? null, p.currency ?? null]);
  };
  return key(a) === key(b);
}

export async function validatePaymentPolicy(store: Store, projectId: string | undefined, organizationId: string, value: unknown): Promise<void> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid payment policy');
  const p = value as PaymentPolicy;
  if (p.budget !== null && (!Number.isSafeInteger(p.budget) || p.budget < 0))
    throw new Error('Budget must be a non-negative whole amount in the smallest unit of its currency');
  if (p.currency !== undefined && (typeof p.currency !== 'string' || !/^[a-z]{3}$/.test(p.currency)))
    throw new Error('Budget currency must be a three-letter ISO 4217 code, e.g. "usd"');
  // A member's own card may be chosen for a task too: choosing it grants
  // nothing, its owner's sharing still decides every payment (wiki features/personal-items § Cards).
  const members = (await store.listOrganizationMemberships(organizationId)).map((member) => member.userId);
  const cards = [...(await store.listCards(projectId, organizationId)), ...(await store.listPersonalCards(members))];
  if (!Array.isArray(p.cardIds) || p.cardIds.some(id => typeof id !== 'string' || !cards.some(c => c.id === id && c.status !== 'canceled' && c.status !== 'inactive')))
    throw new Error('Choose available cards from this organization');
}
