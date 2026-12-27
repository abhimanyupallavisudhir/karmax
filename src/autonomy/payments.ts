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
import { inResolutionOrder, normalizeSharing, possessive, resolutionTier, sharingAlwaysFor, sharingShows,
  type OwnerView, type PersonalSharing, type ResolutionTier } from '../domain/personal-items.js';
import { ownerOnlyText, personalAvatar } from '../platform/personal-owner.js';
import type { Action } from '../platform/autonomy/decide.js';
import { askCardOf, keepCard, orgCardModel, type AskVerdict } from '../platform/autonomy/cards.js';
import { itemPlace, sharingInput, withPlaceCell } from '../platform/autonomy/items.js';
import { CapabilityError, ValidationError } from '../platform/errors.js';
import { fundingRail, raisesInOneStep } from '../domain/card-shortfall.js';
import { approvalPool, type ApprovalShortfall, type PoolState } from './approval-budgets.js';
import { merchantAllowed } from '../domain/card-rules.js';
import { MAX_OPEN_FILL_REPORTS, fillReportKey, fillReportOf, type FillReport } from '../domain/fill-reports.js';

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
  merchantLock?: string[]; // allowed merchants (empty/undefined = any); a host covers its subdomains (merchantAllowed)
  /** Its owner's note to agents and approvers ("only for compute"): advice, never enforced (wiki features/payments § Card notes). */
  note?: string;
  /** The person who wrote `note` (`user:<id>`) and when: only a person writes one. */
  noteBy?: string;
  noteAt?: number;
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
  note?: string;
  /** With `note`: the person writing it (`user:<id>`). */
  noteBy?: string;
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

  async provisionCard(spec: { scope: 'project' | 'organization' | 'global'; scopeId?: string; label: string; cap: number; merchantLock?: string[]; note?: string; noteBy?: string }): Promise<Card> {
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
      ...(spec.note ? { note: spec.note, ...(spec.noteBy ? { noteBy: spec.noteBy } : {}) } : {}),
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
    if (!merchantAllowed(c.merchantLock, merchant)) return { ok: false, reason: 'merchant not allowed' };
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
      label: spec.label, cap: spec.cap, available: spec.cap, merchantLock: spec.merchantLock, ...(spec.note ? { note: spec.note, ...(spec.noteBy ? { noteBy: spec.noteBy } : {}) } : {}),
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
    if (!merchantAllowed(card.merchantLock, merchant)) return { ok: false, reason: 'merchant not allowed' };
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
      cap: spec.cap, available: balance.available, merchantLock: spec.merchantLock, ...(spec.note ? { note: spec.note, ...(spec.noteBy ? { noteBy: spec.noteBy } : {}) } : {}),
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

/** `released`: a granted payment the merchant never charged, released (`reversed`; wiki features/payments § Payments that didn't go through). */
export type SpendStatus = 'granted' | 'needs_approval' | 'needs_funding' | 'denied' | 'released';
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
  if (!merchantAllowed(i.merchantLock, i.merchant)) {
    return { status: 'denied', reason: i.merchant
      ? `merchant "${i.merchant}" not allowed on this card: it pays only ${i.merchantLock!.join(', ')}`
      : `merchant is required for a card that pays only ${i.merchantLock!.join(', ')}` };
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
  /** It asks for a card the task may not use yet: whoever decides that card answers (once, for this task, always). */
  cardAsk?: true;
  /** `report_payment_failed`: recorded, waiting on whoever decides payments on the card to release it. */
  reported?: true;
}

/** How far a decision on a card ask lets the task use the card: this payment, this task, or always. */
export type CardGrantScope = 'once' | 'task' | 'always';
const CARD_GRANT_SCOPES: readonly CardGrantScope[] = ['once', 'task', 'always'];
export const isCardGrantScope = (value: unknown): value is CardGrantScope => CARD_GRANT_SCOPES.includes(value as CardGrantScope);
/** decide() for a payment on a person's card (BudgetService.personalTerms says how; the authorization rule asks it live). */
export async function personalCardTerms(store: Store, ctx: Pick<SpendCtx, 'taskId'> & Partial<Pick<SpendCtx, 'projectId' | 'organizationId' | 'participant'>>, card: Card,
  spend?: { amount: number; merchant?: string | null; why?: string | null },
  /** The payment goes ahead on this verdict now (decide(): logged, counted by the burst brake); else only what it would say. */
  { paying = false }: { paying?: boolean } = {}): Promise<{ owner: string; allowed: boolean; reason: string; ask?: { verdict: AskVerdict; action: Action } } | undefined> {
  if (card.scope !== 'user' || !card.scopeId) return undefined;
  const owner = card.scopeId;
  const person = await store.taskPersonUserId(ctx.taskId);
  const name = (await store.userDisplayName(owner)) ?? 'its owner';
  const reason = person === owner ? `${name} approves this payment on their card “${card.label}”, as their Autonomy says`
    : `${name} decides payments on their card “${card.label}”`;
  const { autonomyFor } = await import('../platform/autonomy/index.js');
  const autonomy = autonomyFor(store);
  const amount = spend ? { minor: spend.amount, currency: cardCurrency(card) } : undefined;
  const label = `${card.label}${card.last4 ? ` ••${card.last4}` : ''}`;
  const action: Action = { surface: 'spend', row: person === owner ? 'money' : 'lending', kind: 'purchase', place: itemPlace(card.id),
    resource: { id: card.id, label }, owner: { kind: 'user', userId: owner }, ...(amount ? { amount } : {}),
    what: `Pay${spend?.merchant ? ` ${spend.merchant}` : ''} with “${label}”`, ...(spend?.why ? { why: spend.why.slice(0, 500) } : {}), outward: true };
  const actor = { taskId: ctx.taskId, ...(person ? { personUserId: person } : {}), organizationId: ctx.organizationId ?? '', projectId: ctx.projectId ?? '',
    principal: `task:${ctx.taskId}`, ...(ctx.participant ? { participant: ctx.participant } : {}) };
  const sharing = await sharingInput(autonomy.deps.tables, owner, person ?? undefined, normalizeSharing(card.sharing));
  const verdict = paying ? await autonomy.decide(actor, action, sharing) : await autonomy.evaluate(actor, action, sharing);
  // Beyond the budget is the budget's to ask (as ever): Money's Do never reaches past it, and nothing here passes it.
  const allowed = verdict.verdict === 'allow' || (verdict.verdict === 'ask' && verdict.cause === 'budget');
  if (verdict.verdict === 'block') return { owner, allowed: false, reason: `${name}’s “${card.label}”: ${verdict.reason}` };
  // (Their own task's payment is Money, never an Authorizer's; someone else's task is Lending, which their table may route to one.)
  const ask = verdict.verdict === 'ask' && !allowed ? { verdict, action } : undefined;
  return { owner, allowed, reason, ...(ask ? { ask } : {}) };
}

/**
 * decide() for a payment on an organization's or a project's card (phase 4; wiki features/autonomy § Organizations and
 * projects): Money of the organization's table and the task's project's (never looser), and the task's own field —
 * never the person's table (Decision 1: their Money is about their money). Full (and Do) pays within the budget as
 * before phase 4; any other cell asks the people who approve payments, every payment, in budget too. `paying`: the
 * payment goes ahead on this verdict now (decide(): logged in its person's log, counted by their burst brake).
 */
export async function orgCardTerms(store: Store, ctx: Pick<SpendCtx, 'taskId'> & Partial<Pick<SpendCtx, 'projectId' | 'organizationId' | 'participant'>>, card: Card,
  spend?: { amount: number; merchant?: string | null; why?: string | null },
  { paying = false }: { paying?: boolean } = {}): Promise<{ allowed: boolean; blocked?: true; reason: string; ask?: { verdict: AskVerdict; action: Action } } | undefined> {
  if (card.scope !== 'organization' && card.scope !== 'project') return undefined;
  const projectId = ctx.projectId || (await store.getTask(ctx.taskId))?.projectId || '';
  const organizationId = ctx.organizationId || (await store.getProject(projectId))?.organizationId || 'org_personal';
  const person = await store.taskPersonUserId(ctx.taskId);
  const { autonomyFor } = await import('../platform/autonomy/index.js');
  const autonomy = autonomyFor(store);
  const label = `${card.label}${card.last4 ? ` ••${card.last4}` : ''}`;
  const action: Action = { surface: 'spend', row: 'money', kind: 'purchase', place: itemPlace(card.id), resource: { id: card.id, label },
    ...(spend ? { amount: { minor: spend.amount, currency: cardCurrency(card) } } : {}),
    what: `Pay${spend?.merchant ? ` ${spend.merchant}` : ''} with “${label}”`, ...(spend?.why ? { why: spend.why.slice(0, 500) } : {}), outward: true, org: {} };
  const actor = { taskId: ctx.taskId, ...(person ? { personUserId: person } : {}), organizationId, projectId, principal: `task:${ctx.taskId}`,
    ...(ctx.participant ? { participant: ctx.participant } : {}) };
  const verdict = paying ? await autonomy.decide(actor, action) : await autonomy.evaluate(actor, action);
  if (verdict.verdict === 'block') return { allowed: false, blocked: true, reason: `“${card.label}”: ${verdict.reason}` };
  // Beyond the budget is the budget's own ask (as ever): Money's Do never reaches past it.
  const allowed = verdict.verdict === 'allow' || (verdict.verdict === 'ask' && verdict.cause === 'budget');
  const whose = verdict.verdict === 'ask' && verdict.scope?.kind === 'project' ? 'The project’s' : 'The organization’s';
  return { allowed, reason: allowed ? 'within the budget' : `${whose} Autonomy asks before payments with “${card.label}”`,
    ...(verdict.verdict === 'ask' && !allowed ? { ask: { verdict, action } } : {}) };
}

/** How long after its approval an agent may still report that its payment didn't go through. */
export const FAILED_FILL_WINDOW_MS = 24 * 60 * 60_000;
export { MAX_OPEN_FILL_REPORTS, fillReportKey, fillReportOf, type FillReport } from '../domain/fill-reports.js';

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
  private async reaches(ctx: SpendCtx, cardId: string, requestId?: string): Promise<boolean> {
    return (await this.reachable(ctx, requestId)).some(({ card }) => card.id === cardId);
  }

  /** Whether a task may still fill `requestId`'s card: usable, or granted to that payment alone. */
  async reachesFor(ctx: SpendCtx, cardId: string, requestId: string): Promise<boolean> {
    return this.reaches(ctx, cardId, requestId);
  }

  /** The organization a spend belongs to. */
  private async organizationOf(ctx: Pick<SpendCtx, 'organizationId' | 'projectId'>): Promise<string> {
    return ctx.organizationId ?? (await this.store.getProject(ctx.projectId))?.organizationId ?? 'org_personal';
  }

  /**
   * A person's card, as a spend of `ctx`'s task meets it (wiki features/autonomy § Spending): decide() on its owner's
   * Money row at the card (their own task), or Lending through its Sharing (anyone else's) — a payment from their money
   * is never an Authorizer's. `allowed`: it pays without asking them, within the budget, caps and merchant locks, which
   * still hold (a payment beyond the budget asks as ever). Otherwise `ask` is the card decide() would show.
   */
  private personalTerms(ctx: Parameters<typeof personalCardTerms>[1], card: Card, spend?: Parameters<typeof personalCardTerms>[3], opts?: Parameters<typeof personalCardTerms>[4]) {
    return personalCardTerms(this.store, ctx, card, spend, opts);
  }

  private orgTerms(ctx: Parameters<typeof orgCardTerms>[1], card: Card, spend?: Parameters<typeof orgCardTerms>[3], opts?: Parameters<typeof orgCardTerms>[4]) {
    return orgCardTerms(this.store, ctx, card, spend, opts);
  }

  /** Whether `by` may approve a payment on `owner`'s card here: the owner, while a member and their account open, or the
   * Authorizer they chose for this organization where decide() routes it to them now (someone else's task: Lending —
   * never their own task's Money). */
  private async personalDecides(card: Card, by: string, organizationId: string, terms?: { ask?: { verdict: AskVerdict } }): Promise<boolean> {
    const owner = card.scopeId!;
    if (!(await this.store.hasOrganizationMembershipAsync(organizationId, owner))) return false;
    if (by === `user:${owner}`) return !(await this.store.kvGet(`account-closed:${owner}`));
    const decider = terms?.ask?.verdict.decider;
    if (by.startsWith('avatar:') && decider?.kind === 'authorizer')
      return (await personalAvatar(this.store, owner, organizationId))?.id === by.slice('avatar:'.length);
    return false;
  }

  /** A spend's result, saying whose card it is when a person's. */
  private async withOwner(result: SpendResult): Promise<SpendResult> {
    if (!result.cardId) return result;
    const card = (await this.store.getCard(result.cardId)) as Card | undefined;
    return card?.scope === 'user' && card.scopeId ? { ...result, ownerUserId: card.scopeId } : result;
  }

  private async reachable(ctx: SpendCtx, requestId?: string): Promise<Array<{ card: Card; tier: ResolutionTier }>> {
    return (await this.verdicts(ctx, requestId)).flatMap(({ card, tier }) => tier === undefined ? [] : [{ card, tier }]);
  }

  /**
   * Cards granted to a task by whoever decides them (a card ask answered "for
   * this task" or "always"), and with `requestId`, the one granted to that
   * payment alone ("once"). A grant is a decision about that card, so it holds
   * past the task's selection, its ancestors' and its `use-card`; an agent's own
   * narrower list (set by whoever edits the task) still applies.
   */
  async cardGrants(taskId: string, requestId?: string): Promise<string[]> {
    const parse = (raw: string | undefined | null): string[] => { try { const v = JSON.parse(raw ?? '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };
    const once = requestId ? await this.store.kvGet(`card-grant:${requestId}`) : undefined;
    return [...parse(await this.store.kvGet(`card-grants:${taskId}`)), ...(once ? [once] : [])];
  }

  /**
   * Every card a task's agent could be meant to pay with, and whether it can:
   * its order (`tier`) when it can, else what keeps it out (`blocked`), naming
   * whose choice that is. A card passes every layer that narrows it: the
   * task's own cards, its agent's, those of every task it spends under (its
   * budget family's ancestors: a parent, the task whose agent created it, the
   * Authorizer it forks), and the authority of each of them (`use-card:`) —
   * unless whoever decides the card granted it (`cardGrants`; with
   * `requestId`, that payment's own "once" too), which lifts every layer but
   * the agent's own list. The one place reach is decided, so a refusal says
   * what actually refused, and a blocked card is the one a task may ask for.
   */
  private async verdicts(ctx: SpendCtx, requestId?: string): Promise<CardVerdict[]> {
    const organizationId = await this.organizationOf(ctx);
    const visible = (await this.store.listCards(ctx.projectId, ctx.organizationId))
      .filter((card) => card.status !== 'canceled' && card.status !== 'inactive') as Card[];
    const task = await this.store.getTask(ctx.taskId);
    const params = task?.params;
    const agent = participantAuthorization(params, ctx.participant);
    const storedCaps = (agent ?? params?._authorization as { capabilities?: string[] } | undefined)?.capabilities;
    const permissions = new PermissionRequests(this.store, organizationId);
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
    const grants = new Set(await this.cardGrants(ctx.taskId, requestId));
    const named = (card: Card) => `“${card.label}”`;
    const ref = (t: { num?: number | null; id: string; title: string }) => `task #${t.num ?? t.id} (${JSON.stringify(t.title)})`;
    const labels = (ids: string[]) => ids.map((id) => visible.find((card) => card.id === id)).filter((card): card is Card => !!card).map(named);
    const agentBlock = (card: Card): CardBlock | undefined => agentCards && !agentCards.includes(card.id)
      ? { kind: 'agent', reason: `${named(card)} is not one of the ${participantLabel(ctx.participant ?? MAIN_AGENT, taskAgentKeys(task))}'s own cards` } : undefined;
    // What keeps a card out once it is the task's (or, for a person's card, shown to its person).
    const beyondTask = (card: Card): CardBlock | undefined => {
      const agentBlocks = agentBlock(card);
      if (agentBlocks) return agentBlocks;
      if (!allows(own, `use-card:${card.id}`)) return { kind: 'authority', reason: `this task's authority does not include paying with ${named(card)}` };
      for (const layer of above) if (!allows(layer.scoped, `use-card:${card.id}`))
        return { kind: 'ancestor-authority', by: layer.task, reason: `${ref(layer.task)}, which this task spends under, may not pay with ${named(card)}` };
      return undefined;
    };
    // A card granted to this task (or this payment) passes every layer but its agent's own list.
    const judged = (card: Card, blocked: CardBlock | undefined, tier: () => ResolutionTier): CardVerdict => {
      if (blocked && grants.has(card.id) && !agentBlock(card)) blocked = undefined;
      return blocked ? { card, blocked } : { card, tier: tier() };
    };
    const verdicts: CardVerdict[] = visible.map((card) => {
      const tier = () => resolutionTier({ ownerProjectId: card.scope === 'project' ? card.scopeId : undefined }, { chosen: false, personUserId: person });
      if (!ownCards.includes(card.id)) return judged(card, { kind: 'task', reason: `${named(card)} is not one of this task's cards` }, tier);
      const limiting = card.scope === 'user' ? undefined : above.find(({ cardIds }) => !cardIds.includes(card.id));
      if (limiting) {
        const allowed = labels(limiting.cardIds);
        return judged(card, { kind: 'ancestor-cards', by: limiting.task,
          reason: `${ref(limiting.task)}, which this task spends under, allows ${allowed.length ? `only ${allowed.join(', ')}` : 'no cards'}: add ${named(card)} to its cards too` }, tier);
      }
      return judged(card, beyondTask(card), tier);
    });
    // People's own cards: of members of this organization, now, shown to this
    // task's person. A task's (or project's) card selection is a choice among
    // the organization's cards; a person's card is chosen by naming it there.
    if (!person) return verdicts;
    const members = (await this.store.listOrganizationMemberships(organizationId)).map((member) => member.userId);
    for (const card of (await this.store.listPersonalCards(members)) as Card[]) {
      if (!sharingShows(normalizeSharing(card.sharing), card.scopeId!, person)) continue;
      verdicts.push(judged(card, beyondTask(card),
        () => resolutionTier({ ownerUserId: card.scopeId }, { chosen: taskCards.includes(card.id) || grants.has(card.id), personUserId: person })));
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

  /**
   * The cards a task may ASK for but not use yet (wiki features/payments §
   * Asking for a card): its person's own, the project's and the organization's
   * outside its selection (or its ancestors'), and other members' cards they
   * show their organization. Never another person's private card, nor one its
   * agent's own list leaves out. Each says why it isn't usable yet.
   */
  async requestable(ctx: SpendCtx): Promise<Array<{ card: Card; tier: ResolutionTier; why: string }>> {
    const task = await this.store.getTask(ctx.taskId);
    const agentCards = participantAuthorization(task?.params, ctx.participant)?.paymentPolicy?.cardIds;
    const person = await this.store.taskPersonUserId(ctx.taskId);
    // Whose selection this task's is: its own, or — a sub-task with none of its own — the task it inherits it from.
    const from = await this.selectionOwner(ctx.taskId);
    const why = (blocked: CardBlock): string => {
      if (blocked.kind === 'task')
        return from && from.id !== ctx.taskId ? `task #${from.num ?? from.id}’s card selection, which this sub-task inherits, leaves it out`
          : from && !from.own ? 'it isn’t one of this project’s default cards' : 'it isn’t chosen for this task';
      return blocked.reason;
    };
    // Every card it can't use, except one its agent's own list leaves out (set by whoever edits the task: nothing to ask).
    return (await this.verdicts(ctx)).flatMap(({ card, blocked }) => !blocked || blocked.kind === 'agent' || (agentCards && !agentCards.includes(card.id)) ? []
      : [{ card, why: why(blocked), tier: resolutionTier(card.scope === 'user' ? { ownerUserId: card.scopeId } : { ownerProjectId: card.scope === 'project' ? card.scopeId : undefined },
        { chosen: false, personUserId: person }) }]);
  }

  /** The task whose own card selection `taskId` spends under: itself, or the ancestor a sub-task without a policy of its own inherits it from (resolvePaymentPolicy). */
  private async selectionOwner(taskId: string): Promise<{ id: string; num?: number; own: boolean } | undefined> {
    const seen = new Set<string>();
    let task = await this.store.getTask(taskId);
    while (task && !seen.has(task.id)) {
      seen.add(task.id);
      const own = !!task.params?.paymentPolicy;
      if (own || !delegatedFromParent(task)) return { id: task.id, own, ...(task.num != null ? { num: task.num } : {}) };
      task = await this.store.getTask(task.parentTaskId);
    }
    return undefined;
  }

  /** Every card a task may ask for, whose each is (`list_payments`' requestable ones), in the order tavya would pick them. */
  async describeRequestable(ctx: SpendCtx): Promise<Array<{ card: Card; owner: OwnerView; why: string }>> {
    const person = await this.store.taskPersonUserId(ctx.taskId);
    const ask = (await this.requestable(ctx)).map((entry, index) => ({ ...entry, index })).sort((a, b) => a.tier - b.tier || a.index - b.index);
    const out: Array<{ card: Card; owner: OwnerView; why: string }> = [];
    for (const { card, why } of ask) out.push({ card, why, owner: await cardOwnerView(this.store, card, person) });
    return out;
  }

  /**
   * The card `args` names (`card_name` — its name, else its last four digits —
   * or `card_id`), among those the task uses and those it may ask for. Never
   * another card in its place: a name that fits none, or several equally, is
   * refused with how to name one.
   */
  private async namedCard(ctx: SpendCtx, args: SpendArgs): Promise<{ card: Card; ask?: string } | { denied: string }> {
    const all = [...(await this.reachable(ctx)).map((entry) => ({ ...entry, ask: undefined as string | undefined })),
      ...(await this.requestable(ctx)).map(({ card, tier, why }) => ({ card, tier, ask: why }))];
    const listHint = 'list_payments lists the cards this task may use and those it may ask for (requestable: true)';
    if (args.cardName) {
      const name = args.cardName.trim().toLowerCase();
      let matches = all.filter(({ card }) => card.label.trim().toLowerCase() === name);
      const digits = /(?:^|\D)(\d{4})$/.exec(name)?.[1];
      if (!matches.length && digits) matches = all.filter(({ card }) => card.last4 === digits);
      if (!matches.length) {
        // A card it can't even ask for (its agent's own list leaves it out) says so.
        const refused = await this.refusal(ctx, { cardName: args.cardName });
        return { denied: refused ? `It can’t pay with “${args.cardName.trim()}”: ${refused}.` : `No card named “${args.cardName.trim()}” is one this task may use or ask for: ${listHint}.` };
      }
      // One it uses before one it would ask for; then the order tavya picks (the task's person's own before the organization's).
      const usable = matches.filter((match) => !match.ask);
      const pool = usable.length ? usable : matches;
      const first = Math.min(...pool.map(({ tier }) => tier));
      const best = pool.filter(({ tier }) => tier === first);
      if (best.length !== 1) return { denied: `“${args.cardName.trim()}” names several cards: name one by card_id (${listHint}).` };
      if (args.cardId && args.cardId !== best[0]!.card.id) return { denied: 'card_name and card_id name different cards' };
      return { card: best[0]!.card, ...(best[0]!.ask ? { ask: best[0]!.ask } : {}) };
    }
    const hit = all.find(({ card }) => card.id === args.cardId);
    if (!hit) {
      const refused = await this.refusal(ctx, { cardId: args.cardId });
      return { denied: refused ? `It can’t pay with that card: ${refused}.` : `The card ${args.cardId} is not one this task may use or ask for: ${listHint}.` };
    }
    return { card: hit.card, ...(hit.ask ? { ask: hit.ask } : {}) };
  }

  /** Whether a waiting request asks for a card its task may not use yet, and why not. */
  async cardAskOf(requestId: string): Promise<{ why: string } | undefined> {
    const raw = await this.store.kvGet(`spend-card-ask:${requestId}`);
    if (!raw) return undefined;
    try { return JSON.parse(raw) as { why: string }; } catch { return { why: '' }; }
  }

  /** Whether `request`'s card is still within reach of its task: usable (its own grant counted), or, while it waits, still one the task may ask for. */
  async requestReachable(ctx: SpendCtx, request: { id: string; cardId?: string | null; status?: string }): Promise<boolean> {
    if (!request.cardId) return false;
    if (await this.reaches(ctx, request.cardId, request.id)) return true;
    return ['pending_approval', 'needs_funding'].includes(String(request.status)) && !!(await this.cardAskOf(request.id))
      && (await this.requestable(ctx)).some(({ card }) => card.id === request.cardId);
  }

  /**
   * Who decides a card, in words for an agent ("Abhimanyu", "whoever may
   * approve payments here"): a person's card its owner (or their Authorizer),
   * an organization's or project's card whoever holds payment:write there.
   */
  private async deciderText(card: Card): Promise<string> {
    if (card.scope === 'user' && card.scopeId) return (await this.store.userDisplayName(card.scopeId)) ?? 'its owner';
    return 'whoever may approve payments here';
  }

  /** A spend on a card the task may only ask for: waits on whoever decides that card. */
  private async askForCard(ctx: SpendCtx, args: SpendArgs, card: Card, why: string): Promise<SpendResult> {
    const organizationId = await this.organizationOf(ctx);
    const provider = this.provider(card);
    const refreshed = await provider.getCard(card.id) ?? card;
    // What the card itself refuses, it refuses now: asking can't get past its merchants or its cap.
    if (!merchantAllowed(refreshed.merchantLock, args.merchant))
      return { status: 'denied', cardId: card.id, reason: args.merchant
        ? `merchant "${args.merchant}" not allowed on “${card.label}”: it pays only ${refreshed.merchantLock!.join(', ')}`
        : `merchant is required for “${card.label}”, which pays only ${refreshed.merchantLock!.join(', ')}` };
    const left = await this.remainingCap(provider, refreshed);
    if (args.amount > left)
      return { status: 'denied', cardId: card.id, reason: card.scope === 'user' ? await capReason(this.store, refreshed, left) : 'exceeds the card hard cap' };
    const reason = `“${card.label}” isn’t one of this task’s cards yet (${why}): ${await this.deciderText(card)} decides whether it may pay with it — this payment, for this task, or always`;
    const created = await this.store.paymentTransaction(async () => {
      const duplicate = await this.existing(ctx, args);
      if (duplicate) return duplicate;
      const request = await this.store.createPaymentSpendRequest({ organizationId, projectId: ctx.projectId,
        taskId: ctx.taskId, cardId: card.id, amount: args.amount, currency: card.currency,
        merchant: args.merchant, why: args.why, status: 'pending_approval', reason, participant: ctx.participant });
      await this.store.kvSet(`spend-card-ask:${request.id}`, JSON.stringify({ why, at: Date.now() }));
      return request;
    });
    return { ...(await this.withOwner(this.result(created))), cardAsk: true };
  }

  /**
   * Record a decision letting a task use a card it asked for: `once` (this
   * payment), `task` (this task, past its selection and its ancestors'), or
   * `always` — a person's card: the asking task's person from now on (the
   * caller adds them to its sharing); an organization's or project's card: also
   * a default card of the project, wherever its default selection is kept.
   */
  private async grantCard(request: { id: string; taskId: string; projectId: string; organizationId: string }, card: Card,
    scope: CardGrantScope, by: string): Promise<void> {
    // Read and written under the payment lock: two approvals at once never lose each other's grant.
    await this.store.paymentTransaction(async () => {
      await this.store.kvSet(`card-grant:${request.id}`, card.id);
      if (scope !== 'once') {
        const granted = new Set(await this.cardGrants(request.taskId));
        granted.add(card.id);
        await this.store.kvSet(`card-grants:${request.taskId}`, JSON.stringify([...granted]));
      }
      if (scope === 'always' && card.scope !== 'user') {
        const project = ((await this.store.getSettings(request.projectId, 'payments')) ?? {}) as { cardIds?: string[] };
        const orgKey = `organization:${request.organizationId}`;
        const org = ((await this.store.getSettings(orgKey, 'payments')) ?? {}) as { cardIds?: string[] };
        // Whichever layer sets this project's default cards gains it; with none set, every card already is one.
        if (Array.isArray(project.cardIds)) {
          if (!project.cardIds.includes(card.id)) await this.store.setSettings(request.projectId, 'payments', { ...project, cardIds: [...project.cardIds, card.id] });
        } else if (Array.isArray(org.cardIds) && !org.cardIds.includes(card.id))
          await this.store.setSettings(orgKey, 'payments', { ...org, cardIds: [...org.cardIds, card.id] });
      }
    });
    await this.store.appendAudit({ principalId: by, action: 'payment.card.granted', scopeKey: `project:${request.projectId}`,
      detail: { requestId: request.id, taskId: request.taskId, cardId: card.id, scope } });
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
      if (!(await this.reaches(ctx, request.cardId, request.id)))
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
        : request.status === 'needs_funding' ? 'needs_funding' : request.status === 'reversed' ? 'released' : 'denied';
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
    // A named card pays, or is asked for; never another card in its place (#1566).
    let ask: string | undefined;
    let namedCard: Card | undefined;
    if (args.cardName || args.cardId) {
      const named = await this.namedCard(ctx, args);
      if ('denied' in named) return { status: 'denied', reason: named.denied };
      args = { ...args, cardId: named.card.id };
      ask = named.ask;
      namedCard = named.card;
    }
    const duplicate = (await this.existing(ctx, args));
    if (duplicate) {
      if (duplicate.cardId && !(await this.requestReachable(ctx, duplicate)))
        return { status: 'denied', reason: 'card is no longer selected for this task', requestId: duplicate.id };
      const asks = duplicate.cardId && (await this.cardAskOf(duplicate.id)) ? { cardAsk: true as const } : {};
      return { ...(await this.withOwner(this.result(duplicate))), ...asks };
    }
    if (ask && namedCard) return this.askForCard(ctx, args, namedCard, ask);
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
    const personal = await this.personalTerms({ ...ctx, organizationId }, refreshed, args, { paying: true });
    const organization = personal ? undefined : await this.orgTerms({ ...ctx, organizationId }, refreshed, args, { paying: true });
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
      // An organization's or project's card: its table may ask people before every payment, in budget too (or refuse it).
      const decision: SpendDecision = !personal ? (organization?.blocked ? { status: 'denied', reason: organization.reason }
          : organization && !organization.allowed && budgeted.status !== 'denied' ? { status: 'needs_approval', reason: organization.reason } : budgeted)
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
    // Asking its owner: the one card (what, where, how much, why, “Always ▾”), kept with the request.
    if (reserved.created && pending.status === 'pending_approval' && personal?.ask)
      await keepCard(this.store, 'spend', pending.id, { ...askCardOf(personal.ask.verdict, personal.ask.action),
        decider: personal.ask.verdict.decider.kind === 'authorizer' ? 'authorizer' : 'person', owner: personal.owner });
    if (reserved.created && pending.status === 'pending_approval' && organization?.ask)
      await keepCard(this.store, 'spend', pending.id, orgCardModel(organization.ask.verdict, organization.ask.action, organizationId));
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
    const typed = () => new CapabilityError(`Its card was typed into ${request.merchant ?? 'the checkout'}, so only the bank knows whether it was charged: `
      + 'report it (report_payment_failed) and whoever decides payments on the card releases it once the statement shows no charge.');
    const filled = async () => Number(await this.store.kvGet(`payment-fill:${request.id}`) ?? 0) > 0;
    if (opts.byRequester && await filled()) throw typed();
    const report = await fillReportOf(this.store, request.id);
    let changed = false;
    const released = await this.store.paymentTransaction(async () => {
      // Decided on the row as it is now: a release that lost a race to another (or to a fill) changes nothing.
      const current = await this.store.getPaymentSpendRequest(request.id);
      if (current.status !== 'settled') return current;
      if (opts.byRequester && await filled()) throw typed();
      changed = true;
      await provider.restore!(card.id, current.amount);
      await this.store.kvDelete(fillReportKey(current.id));
      await this.store.appendAudit({ principalId: opts.by, action: 'payment.released', scopeKey: `project:${current.projectId}`,
        detail: { requestId: current.id, taskId: current.taskId, cardId: current.cardId, amount: current.amount, currency: current.currency,
          reason, byRequester: !!opts.byRequester, ...(report ? { report } : {}) } });
      if (current.providerAuthorizationId) await this.store.upsertPaymentTransaction({ organizationId: current.organizationId,
        projectId: current.projectId, taskId: current.taskId, cardId: current.cardId, spendRequestId: current.id,
        provider: provider.name, providerId: current.providerAuthorizationId, kind: 'transaction', status: 'reversed',
        amount: current.amount, currency: current.currency, merchant: current.merchant });
      return this.store.updatePaymentSpendRequest(current.id, { status: 'reversed', reason: `Not charged: ${reason}`, resolvedBy: opts.by });
    });
    if (changed) await this.store.appendEvent({ taskId: request.taskId, type: 'spend.released', ts: Date.now(),
      payload: { requestId: request.id, amount: request.amount, currency: request.currency, reason, by: opts.by, reported: !!report,
        ...(request.resolvedBy ? { approvedBy: request.resolvedBy } : {}) } });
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
      // A card ask waits on whoever decides that card, never on the budget: it holds nothing up.
      if (request.cardId && (await this.cardAskOf(request.id)) && !(await this.reaches(requester, request.cardId, request.id))) continue;
      // Waiting on a person's say, not on the budget: it holds nothing up.
      const card = request.cardId ? (await this.store.getCard(request.cardId)) as Card | undefined : undefined;
      if (card && !((await this.personalTerms(requester, card, request))?.allowed ?? true)) continue;
      // Waiting on the people its organization's table asks: the budget never answers for them.
      if (card && !((await this.orgTerms(requester, card, request))?.allowed ?? true)) continue;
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
  async retireUnreachable(request: { id: string; taskId: string; projectId: string; organizationId: string; participant?: string | null; status?: string },
    card: Card): Promise<SpendResult | undefined> {
    if (card.scope !== 'user' || !card.scopeId) return undefined;
    const ctx = { projectId: request.projectId, taskId: request.taskId, organizationId: request.organizationId, participant: request.participant ?? undefined };
    if (await this.requestReachable(ctx, { ...request, cardId: card.id, status: request.status ?? 'pending_approval' })) return undefined;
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

  /**
   * "Raise limit and pay" (wiki features/payments § A card's limit too low): a payment waiting on its
   * card's funds, on a rail whose funds are tavya's own record (a saved card's mirrored limit; test
   * funds), raised by exactly what is missing and approved, as one decision. Whoever calls it has been
   * judged both to approve the payment and to raise the card's limit (the gateway). Both or neither:
   * if the approval does not go through (an approval budget too short, the task ended, a denial), the
   * raise is taken back. Two clicks at once raise it once (the shortfall is read under the payment lock).
   */
  async raiseLimitAndApprove(requestId: string, resolvedBy: string, opts: Parameters<BudgetService['approve']>[3] = {}): Promise<SpendResult & { raised?: number }> {
    const request = await this.store.getPaymentSpendRequest(requestId);
    if (!request) return { status: 'denied', reason: 'spend request not found' };
    if (request.status !== 'needs_funding' || !request.cardId) return this.approve(requestId, resolvedBy, false, opts);
    const card = (await this.store.getCard(request.cardId)) as Card | undefined;
    if (!card) return this.approve(requestId, resolvedBy, false, opts);
    if (card.scope === 'user' || !raisesInOneStep(fundingRail(card.provider)))
      throw new ValidationError(card.scope === 'user' ? 'a person raises their own card’s limit from their profile'
        : 'this card draws on a balance held with its provider: add funds there, then approve it');
    const provider = this.provider(card);
    const raised = await this.store.paymentTransaction(async () => {
      const current = await this.store.getPaymentSpendRequest(requestId);
      if (current?.status !== 'needs_funding') return undefined;
      const before = (await provider.getCard(card.id) ?? card) as Card;
      const short = current.amount - before.available;
      if (short <= 0) return undefined;
      await provider.fund(card.id, short);
      const after = (await this.store.getCard(card.id)) as Card;
      return { short, cap: after.cap - before.cap, available: after.available - before.available };
    });
    const scopeKey = `project:${request.projectId}`;
    if (raised) await this.store.appendAudit({ principalId: resolvedBy, action: 'payment.card.limit-raised', scopeKey,
      detail: { cardId: card.id, amount: raised.short, requestId } });
    // Not paid: what this raised goes back, as far as nothing else has used it meanwhile.
    const restore = async (outcome: string) => {
      if (!raised) return;
      await this.store.paymentTransaction(async () => {
        const now = (await this.store.getCard(card.id)) as Card | undefined;
        if (!now || now.available < raised.available) return;
        await this.store.updateCard(card.id, { cap: now.cap - raised.cap, available: now.available - raised.available });
      });
      await this.store.appendAudit({ principalId: resolvedBy, action: 'payment.card.limit-restored', scopeKey,
        detail: { cardId: card.id, amount: raised.short, requestId, outcome } });
    };
    let outcome: SpendResult;
    try { outcome = await this.approve(requestId, resolvedBy, false, opts); }
    catch (error) { await restore('refused'); throw error; }
    if (outcome.status === 'granted') return { ...outcome, ...(raised ? { raised: raised.short } : {}) };
    await restore(outcome.status);
    return outcome;
  }

  /** Approve a waiting spend as `resolvedBy`. On a person's card only its
   * owner (or the Authorizer they chose for it) approves — anyone else is refused
   * with a CapabilityError — and `always` lets the asking task's person pay
   * with it without asking from now on, within their tasks' budgets. */
  async approve(requestId: string, resolvedBy: string, onlyWithinBudget = false, opts: { always?: boolean;
    /** Whose approval budget it draws on, when not `resolvedBy` (an Authorizer's fork decides as `avatar:<id>`). */
    approver?: string;
    /** "Approve all I hold": only within a budget someone set, and never past it, Owners too. */
    automatic?: boolean;
    /** A card ask: how far the approval lets the task use the card (default this payment only). */
    grant?: CardGrantScope } = {}): Promise<SpendResult> {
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
    const asker = { projectId: request.projectId, taskId: request.taskId, organizationId: request.organizationId,
      participant: request.participant ?? undefined };
    // A card the task asked for (wiki features/payments § Asking for a card): approving it is the
    // decision to let it use the card, which only whoever decides the card makes — never the budget.
    let granting = false;
    if (card && !(await this.reaches(asker, card.id, request.id))) {
      if (!(await this.cardAskOf(request.id)) || !(await this.requestable(asker)).some((entry) => entry.card.id === card.id))
        return { status: 'denied', reason: 'card is no longer selected for this task', requestId };
      if (onlyWithinBudget || resolvedBy.startsWith('system:')) return this.result(request);
      granting = true;
    }
    if (!card) return this.result(await refuse('card no longer exists'));
    // Released by the budget (the release loop only looked): the payment goes ahead on this verdict, its one decide().
    const personal = await this.personalTerms(request, card, request, { paying: resolvedBy === 'system:task-budget' });
    if (personal) {
      // Within the task's budget, a task its owner lets pay is released by the
      // budget; anything else on it is the owner's to approve, never authority's.
      if (onlyWithinBudget && !personal.allowed) return this.result(request);
      if (!(onlyWithinBudget && resolvedBy === 'system:task-budget') && !(await this.personalDecides(card, resolvedBy, request.organizationId, personal)))
        throw new CapabilityError(await ownerOnlyText(this.store, personal.owner, card.label, 'payments on'));
    }
    // An organization's or project's card its table asks about: people approve it, never the budget's release loop.
    const organization = personal ? undefined : await this.orgTerms(request, card, request, { paying: resolvedBy === 'system:task-budget' });
    if (organization?.blocked) return this.result(await refuse(organization.reason));
    if (organization && onlyWithinBudget && !organization.allowed) return this.result(request);
    if (granting) await this.grantCard(request, card, opts.grant ?? 'once', resolvedBy);
    const always = opts.always || (granting && opts.grant === 'always');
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
      if (!(await this.reaches(requester, card.id, request.id))) return current;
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
    if (personal && always && outcome.status === 'granted') {
      const person = await this.store.taskPersonUserId(request.taskId);
      // Their own task: “Always allow” this card on their Money row (an exception at the card; never past the budget).
      if (person === personal.owner) {
        const { autonomyFor } = await import('../platform/autonomy/index.js');
        await autonomyFor(this.store).deps.tables.change({ kind: 'user', id: person },
          (settings) => withPlaceCell(settings, itemPlace(card.id), 'money', 'do', { by: resolvedBy, at: Date.now(), via: 'card', label: card.label }),
          { by: resolvedBy, via: 'card', mayLoosen: resolvedBy === `user:${person}` });
      // Read again where it is written: what its owner changed meanwhile stays; only this person's entry changes.
      } else if (person) await this.store.paymentTransaction(async () => {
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

  /**
   * The asking agent reports that a payment it was granted didn't go through
   * (`report_payment_failed`; wiki features/payments § Payments that didn't
   * go through). While its card was never filled nothing can have been
   * charged, so it is released at once (`release`, byRequester). Once filled,
   * only the bank knows: the report is only recorded and shown to whoever
   * decides payments on the card, and nothing is released until they release
   * it (they can read the statement; tavya can't), so pay → report → pay again
   * never recycles a budget. Its own payments only, once each, within
   * FAILED_FILL_WINDOW_MS of the approval, and at most MAX_OPEN_FILL_REPORTS
   * waiting at once per task.
   */
  async reportFailedPayment(requestId: string, reporter: { taskId: string; participant?: string; by: string }, reason: string): Promise<SpendResult> {
    const text = String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!text) return { status: 'denied', reason: 'say what happened (e.g. “3-D Secure failed”)' };
    const request = await this.store.getPaymentSpendRequest(requestId);
    if (!request || request.taskId !== reporter.taskId || (request.participant ?? MAIN_AGENT) !== (reporter.participant ?? MAIN_AGENT))
      return { status: 'denied', reason: 'only the agent that asked for a payment reports it failed' };
    if (request.status === 'reversed') return this.withOwner(this.result(request));
    const card = request.cardId ? (await this.store.getCard(request.cardId)) as Card | undefined : undefined;
    let provider: PaymentProvider | undefined;
    try { provider = card ? this.provider(card) : undefined; } catch { provider = undefined; }
    if (request.status !== 'settled' || provider?.authorizationMode !== 'immediate' || !provider.restore)
      return { ...this.result(request), status: 'denied', reason: request.status === 'settled' || ['authorized', 'consumed'].includes(request.status)
        ? 'its card’s issuer reports declines and refunds itself: nothing to report' : `nothing to report: the payment is ${request.status}` };
    // Its card never typed into a checkout: nothing can have been charged, so it is released now (as POST …/release would).
    if (!(Number(await this.store.kvGet(`payment-fill:${request.id}`) ?? 0) > 0)) {
      try {
        const released = await this.release(requestId, { by: reporter.by, reason: text, byRequester: true });
        if (released.status === 'reversed') return { ...(await this.withOwner(this.result(released))), reason: `released: its card was never filled, so nothing was charged` };
      } catch (error) {
        // Filled meanwhile: reported below like any other.
        if (!(error instanceof CapabilityError)) return { ...this.result(request), status: 'denied', reason: error instanceof Error ? error.message : String(error) };
      }
    }
    if (await fillReportOf(this.store, requestId)) return { ...this.result(request), reported: true, reason: 'already reported: waiting for whoever decides payments on the card' };
    if (Date.now() - Number(request.approvedAt ?? request.createdAt) > FAILED_FILL_WINDOW_MS)
      return { ...this.result(request), status: 'denied', reason: 'too late to report it: ask whoever decides payments on the card to release it' };
    const report: FillReport = { reason: text, at: Date.now(), by: reporter.by };
    const recorded = await this.store.paymentTransaction(async () => {
      let open = 0;
      for (const other of await this.store.listPaymentSpendRequests({ taskId: request.taskId }))
        if (other.id !== requestId && other.status === 'settled' && await fillReportOf(this.store, other.id)) open++;
      if (open >= MAX_OPEN_FILL_REPORTS) return false;
      await this.store.kvSet(fillReportKey(requestId), JSON.stringify(report));
      await this.store.appendAudit({ principalId: reporter.by, action: 'payment.fill.reported', scopeKey: `project:${request.projectId}`,
        detail: { requestId, taskId: request.taskId, cardId: request.cardId, amount: request.amount, currency: request.currency, reason: text } });
      return true;
    });
    if (!recorded) return { ...this.result(request), status: 'denied',
      reason: `${MAX_OPEN_FILL_REPORTS} of this task’s payments already wait reported as failed: wait for whoever decides payments on the card to answer them` };
    await this.store.appendEvent({ taskId: request.taskId, type: 'spend.fill-reported', ts: Date.now(),
      payload: { requestId, reason: text, amount: request.amount, currency: request.currency, by: reporter.by } });
    return { ...(await this.withOwner(this.result(request))), reported: true,
      reason: `reported: “${text}”. Its card was filled, so only the bank knows: whoever decides payments on the card releases it once the statement shows no charge; until then it still counts.` };
  }

  /** Whoever decides payments on the card says a reported payment did go through: the report is closed, nothing released. */
  async keepReportedPayment(requestId: string, by: string): Promise<SpendResult> {
    const request = await this.store.getPaymentSpendRequest(requestId);
    if (!request) return { status: 'denied', reason: 'spend request not found' };
    const report = await fillReportOf(this.store, requestId);
    if (!report) return { ...this.result(request), status: 'denied', reason: 'nothing reported on this payment' };
    await this.store.kvDelete(fillReportKey(requestId));
    await this.store.appendAudit({ principalId: by, action: 'payment.fill.report-closed', scopeKey: `project:${request.projectId}`,
      detail: { requestId, taskId: request.taskId, report } });
    return this.withOwner(this.result(request));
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
export function paymentPromptContext(cards: Array<{ label: string; id: string; currency?: string | null; owner?: OwnerView; note?: string; merchantLock?: string[] }>,
  policy: PaymentPolicy | undefined, spent: number, budgetLabel = 'Task budget',
  requestable: Array<{ label: string; id: string; currency?: string | null; owner?: OwnerView; note?: string; last4?: string; merchantLock?: string[]; why?: string }> = [],
  excluded: Array<{ label: string; why: string }> = []): string {
  // Whose each card is: "you" (the person this task acts for), a person's name, a project's, or the organization's.
  const whose = (owner?: OwnerView) => !owner ? {} : { owner: owner.you ? 'you' : owner.kind === 'organization' ? 'organization' : `${owner.kind === 'project' ? 'project ' : ''}${owner.name ?? ''}`.trim() };
  // Its owner's rules: the note (their instruction, advice) and the merchants it pays (enforced).
  const rules = (card: { note?: string; merchantLock?: string[] }) => ({
    ...(card.note ? { ownerInstruction: card.note } : {}), ...(card.merchantLock?.length ? { onlyMerchants: card.merchantLock } : {}) });
  if (!cards.length && !requestable.length && !excluded.length) return '';
  const currency = (policy?.currency ?? 'usd').toUpperCase();
  const amount = (minor: number) => `${formatMinorUnits(minor, currency)} ${currency} (amount ${minor})`;
  const scales = [...new Set([currency, ...[...cards, ...requestable].map(card => cardCurrency(card).toUpperCase())])]
    .map(code => `1 ${code} = ${10 ** minorUnitDigits(code)}`).join('; ');
  const noted = [...cards, ...requestable].some((card) => card.note || card.merchantLock?.length);
  return `\n\nPayment cards available to this task: ${JSON.stringify(cards.map(c => ({ name: c.label, id: c.id, currency: cardCurrency(c).toUpperCase(), ...whose(c.owner), ...rules(c) })))}. `
    + `${budgetLabel}: ${policy?.budget == null ? 'unlimited' : amount(policy.budget)}. Spent/reserved: ${amount(spent)}. `
    + `request_spend amounts are in the card currency's smallest unit (${scales}). `
    + 'Use request_spend with card_name to choose a card. Follow the user’s restrictions on each card. Over-budget payments require approval.'
    + (noted ? ' A card’s ownerInstruction is its owner’s own instruction for using it: follow it, and never pay with a card against it (choose another card, or ask). onlyMerchants are the only checkouts it pays.' : '')
    + (cards.some((card) => card.owner?.kind === 'person' && !card.owner.you) ? ' Every payment with another person’s card asks that person first.' : '')
    + (requestable.length ? ` Cards you may ask for (request_spend naming one asks whoever decides it; it never pays with another card instead): ${JSON.stringify(requestable.map(c => ({
      name: c.label, id: c.id, ...(c.last4 ? { last4: c.last4 } : {}), currency: cardCurrency(c).toUpperCase(), ...whose(c.owner), ...rules(c), ...(c.why ? { notUsableYet: c.why } : {}) })))}.` : '')
    + (excluded.length ? ` Chosen for this task but not usable: ${excluded.map(({ label, why }) => `“${label}” (${why})`).join('; ')}: tell the person who chose it.` : '')
    // Here, not in request_spend's description: a harness with a tool budget (Antigravity) drops tools past it.
    + ' A granted payment the merchant did not charge (declined, 3-D Secure failed, abandoned) counts as spent until released: '
    + 'report_payment_failed(request_id, reason) (or POST /api/payments/requests/<request_id>/failed {"reason": "…"} with platform_request) releases it while its card was never filled; '
    + 'after a fill it asks whoever decides payments on the card, who releases it once the statement shows no charge.';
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
