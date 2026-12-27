/**
 * A person's own payment cards (wiki features/personal-items § Cards): cards
 * they already hold, registered on the vault-card rail with their details
 * under their own data key, and shared as they choose. Every organization
 * they belong to reaches them (BudgetService), as long as they are a member.
 *
 * Stripe Issuing stays an organization's rail: a person has no Issuing
 * account of their own in tavya, so their cards are ones they hold.
 */
import { autonomyFor } from '../platform/autonomy/index.js';
import { applyLegacySharing, itemPlace, legacySharing, storedSharing, USE_ROW } from '../platform/autonomy/items.js';
import { NotFoundError, ValidationError } from '../platform/errors.js';
import { normalizeSharing, type PersonalSharing } from '../domain/personal-items.js';
import type { Store } from '../store/db.js';
import { cardRemaining, type Card, type CardDetails, type PaymentProvider, type PaymentRegistry } from './payments.js';

/** The rail a person's card is on. */
export const PERSONAL_CARD_RAIL = 'vault-card';

export interface PersonalCardInput {
  label: string;
  /** The owner's budget for it, in its currency's smallest unit: no task, theirs or anyone's, spends past it. */
  cap: number;
  currency?: string;
  details: CardDetails;
  sharing?: unknown;
  merchantLock?: string[];
  /** Its owner's note to agents and approvers (advice; only the cap and the merchants are enforced). */
  note?: string;
}

/** A person's card as they see it: what has been spent of its cap, and who it is always for. */
export type PersonalCardView = Card & { spent: number; remaining: number; peopleNames?: Record<string, string> };

export class PersonalCards {
  constructor(private store: Store, private rails: Pick<PaymentRegistry, 'get'>) {}

  private rail(): PaymentProvider { return this.rails.get(PERSONAL_CARD_RAIL); }

  private async view(card: Card): Promise<PersonalCardView> {
    const spent = await this.store.cardPaymentSpent(card.id);
    const people = Object.keys(card.sharing?.people ?? {});
    const peopleNames = people.length ? Object.fromEntries(await Promise.all(people.map(async (id) =>
      [id, (await this.store.userDisplayName(id)) ?? 'a former member'] as const))) : undefined;
    return { ...card, spent, remaining: cardRemaining(card, spent), ...(peopleNames ? { peopleNames } : {}) };
  }

  /** Its Sharing as its owner's table says its old fields now (Money at the card; wiki features/autonomy § Personal items). */
  private async asTableSays(userId: string, card: Card): Promise<Card> {
    const settings = await autonomyFor(this.store).deps.tables.get({ kind: 'user', id: userId });
    return { ...card, sharing: legacySharing(settings, itemPlace(card.id), USE_ROW.card, normalizeSharing(card.sharing)) };
  }

  /** Their cards still in use, oldest first. */
  async list(userId: string): Promise<PersonalCardView[]> {
    const cards = ((await this.store.listUserCards(userId)) as Card[]).filter((card) => card.status !== 'canceled');
    return Promise.all(cards.map(async (card) => this.view(await this.asTableSays(userId, card))));
  }

  async get(userId: string, id: string): Promise<Card | undefined> {
    const card = (await this.store.getCard(id)) as Card | undefined;
    if (!card || card.scope !== 'user' || card.scopeId !== userId || card.status === 'canceled') return undefined;
    return this.asTableSays(userId, card);
  }

  private async own(userId: string, id: string): Promise<Card> {
    const card = await this.get(userId, id);
    if (!card) throw new NotFoundError(`no card ${id} of yours`);
    return card;
  }

  /** Register a card they hold. Its number and CVC go to the vault under their own key and are never shown again. */
  async register(userId: string, input: PersonalCardInput, who: { by?: string; mayLoosen?: boolean } = { mayLoosen: true }): Promise<PersonalCardView> {
    const label = String(input.label ?? '').trim();
    if (!label) throw new ValidationError('a card needs a name');
    const card = await this.rail().provisionCard({ scope: 'user', scopeId: userId, label, cap: Number(input.cap),
      currency: input.currency, details: input.details, sharing: { ...normalizeSharing(input.sharing), ownTasks: 'ask', decides: 'me' },
      ...(input.merchantLock?.length ? { merchantLock: input.merchantLock } : {}), ...(input.note ? { note: input.note, noteBy: `user:${userId}` } : {}) });
    const tables = autonomyFor(this.store).deps.tables;
    await applyLegacySharing(tables, userId, itemPlace(card.id), USE_ROW.card, input.sharing,
      { by: who.by ?? `user:${userId}`, mayLoosen: !!who.mayLoosen, label });
    // (Its id is known only now: its old fields as its table now says them.)
    await this.store.updateCard(card.id, { sharing: await storedSharing(tables, userId, itemPlace(card.id), USE_ROW.card, normalizeSharing(input.sharing)) });
    return this.view(await this.asTableSays(userId, card));
  }

  /** Rename it, change its cap (the owner's budget for it) or how it is shared. */
  async update(userId: string, id: string, patch: { label?: unknown; cap?: unknown; sharing?: unknown;
    /** Its note and merchants, already validated and judged (the gateway's editCardRules). */
    rules?: { note?: string | null; noteBy?: string; merchantLock?: string[] | null } },
    /** Who changes its old Sharing fields (their table's now): loosening needs `mayLoosen`. Default: its owner themself. */
    who: { by?: string; mayLoosen?: boolean } = { mayLoosen: true }): Promise<PersonalCardView> {
    const card = await this.own(userId, id);
    const next: { label?: string; cap?: number; available?: number; sharing?: PersonalSharing;
      note?: string | null; noteBy?: string; merchantLock?: string[] | null } = { ...patch.rules };
    if (patch.label !== undefined) {
      const label = String(patch.label).trim();
      if (!label) throw new ValidationError('a card needs a name');
      if (((await this.store.listUserCards(userId)) as Card[]).some((other) => other.id !== id && other.status !== 'canceled'
        && other.label.trim().toLowerCase() === label.toLowerCase())) throw new ValidationError('Card name must be unique among your cards');
      next.label = label;
    }
    if (patch.cap !== undefined) {
      const cap = Number(patch.cap);
      if (!Number.isSafeInteger(cap) || cap <= 0) throw new ValidationError('card limit must be a positive whole amount in its currency’s smallest unit');
      next.cap = cap;
    }
    if (patch.sharing !== undefined) {
      await applyLegacySharing(autonomyFor(this.store).deps.tables, userId, itemPlace(id), USE_ROW.card, patch.sharing,
        { by: who.by ?? `user:${userId}`, mayLoosen: !!who.mayLoosen, label: next.label ?? card.label });
      next.sharing = await storedSharing(autonomyFor(this.store).deps.tables, userId, itemPlace(id), USE_ROW.card, normalizeSharing(patch.sharing, card.sharing));
    }
    await this.store.paymentTransaction(async () => {
      // What is left to declare on the card follows its new cap.
      if (next.cap !== undefined) next.available = Math.max(0, next.cap - (await this.store.cardPaymentSpent(id)));
      await this.store.updateCard(id, next);
    });
    return this.view({ ...(await this.own(userId, id)) });
  }

  /** Remove it: its secrets are destroyed and tasks lose it at once; its payments stay in the ledger. */
  async remove(userId: string, id: string): Promise<void> {
    await this.own(userId, id);
    await this.rail().revoke(id);
  }
}
