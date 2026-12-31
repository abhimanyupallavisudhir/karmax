/**
 * Ask loudness (wiki features/ask-loudness, reports/ask-loudness-2026-12): which asks
 * that reached a person lapsed because they waited, and how many more critical rings
 * tavya's loudness floor (src/domain/ask-loudness.ts) would add. Counts only: no ids,
 * names, titles or words are printed.
 *
 *   psql … -v days=30 -f scripts/ask-loudness-export.sql > export.json   (read-only; keep it private)
 *   npx tsx scripts/ask-loudness-report.ts export.json [--json]
 *
 * Model, stated (each is an approximation of what tavya did not record):
 * - Reached a person: a request a person decided, or one nobody but people could
 *   decide (an Authorizer's that it left to people: avatar.decision-missing); a
 *   request an agent or Authorizer decided did not. A question reached its audience's
 *   people, else the person the task acts for (up the creator chain).
 * - Answered: the request's decision (its record), else its closing event; a question
 *   by the person's next message on the task.
 * - Rang (today's ring policy, src/domain/ring-policy.ts, replayed per person in time
 *   order): only high and critical push (the default), only for a person with a
 *   device then. Critical rings at once. Otherwise: answered within the 2-minute grace
 *   → nothing; the person had written anywhere in tavya within 2 minutes before →
 *   held for presence (reading without writing is not recorded, so presence is
 *   under-counted); 22–08 in their time zone → held to 08:00; over 6 rings in 24 h →
 *   dropped.
 * - Live flow at the ask: the agent called person_browser or use_person_computer on
 *   the task within 30 minutes before it; or a relay log row of the task spans it (rows
 *   keep first/last only); or the person's browser log (last ~500 commands, ~2 days)
 *   has a command of the task within 30 minutes; or the ask is by construction raised
 *   from a command in the person's browser (a site to lend, an action card, a login
 *   to add the page's site to). Rule 3 also counts a person's answer within 15 minutes
 *   or an open time-limited ask (src/scheduling/live-flow.ts).
 * - Cost of waiting: a time-limited ask answered after its limit (or never); the same
 *   request asked again on the task within 6 hours of a slow (> 5 min) or missing
 *   answer; or the agent's own words within 6 hours after the answer (or the ask, if
 *   unanswered) say something lapsed (expired, timed out, signed out, start over, a new
 *   code, a cart or slot gone…). Words are read for this measurement only; the product
 *   reads none.
 */
import fs from 'node:fs';
import { quietHoursEnd, ringDecision, type RingInput } from '../src/domain/ring-policy.js';
import { askTimeLimit } from '../src/domain/message-forms.js';
import type { Urgency } from '../src/domain/types.js';

type Json = Record<string, any>;
interface Export {
  since: number; now: number;
  tasks: Json[]; asks: Json[]; closers: Json[]; messages: Json[]; acts: Json[]; device: Json[];
  relayLog: Json[] | null; browserLog: Json[] | null; records: Json[]; timeZones: Record<string, string> | null;
  devices: Json[] | null; pushSends: Json[] | null; receipts: Json[] | null;
}

const args = process.argv.slice(2);
const flagValue = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const file = args.find((arg, i) => !arg.startsWith('--') && !(i > 0 && args[i - 1] === '--recent'));
if (!file) { console.error('usage: tsx scripts/ask-loudness-report.ts <export.json> [--json]'); process.exit(2); }
const data = JSON.parse(fs.readFileSync(file, 'utf8')) as Export;
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const DEVICE_WINDOW = 30 * MIN, ANSWER_WINDOW = 15 * MIN, COST_WINDOW = 6 * HOUR, SLOW = 5 * MIN;
const LAPSE = /\b(expired|has expired|timed? ?out|time ?out|lapsed|session (?:has )?(?:ended|expired|lapsed)|signed (?:me |us |you )?out|logged (?:me |us |you )?out|log(?:ged)? in again|sign(?:ed)? in again|start(?:ed)? (?:over|again from)|new code|another code|code (?:was |has )?(?:expired|invalid|no longer)|resen[dt] (?:the |a )?code|cart (?:was |is )?(?:emptied|cleared|expired|gone)|slot (?:is |was )?(?:gone|taken|no longer)|offer (?:has )?expired|no longer available|page (?:has )?(?:expired|reloaded)|had to (?:redo|restart))/i;
const DEADLINE = /\b(expires?|expir(?:ing|y)|session|cart|checkout|booking|slot|reservation|offer|deadline|within \d+ ?(?:min|minutes|hours?)|before it (?:lapses|expires|closes)|time-?limited|times? out|one-time|verification code|2fa|otp|\d-digit|texted|a few minutes|urgent)\b/i;

// ── tasks: who each acts for ─────────────────────────────────────────────────
const tasks = new Map(data.tasks.map((task) => [task.id as string, task]));
const createdBy = (task: Json) => { try { return typeof task.createdBy === 'string' ? JSON.parse(task.createdBy) : task.createdBy; } catch { return undefined; } };
function personOf(taskId: string, seen = new Set<string>()): string | undefined {
  const task = tasks.get(taskId);
  if (!task || seen.has(taskId)) return undefined;
  seen.add(taskId);
  const by = createdBy(task);
  if (by?.kind === 'user' && by.userId) return `user:${by.userId}`;
  if (by?.taskId) return personOf(by.taskId, seen);
  return task.parentTaskId ? personOf(task.parentTaskId, seen) : undefined;
}

// ── what closed each request, and who decided it ────────────────────────────
const records = new Map<string, Json>();
for (const record of data.records) if (record.id) records.set(record.id, record);
const closersByRequest = new Map<string, Json[]>();
for (const closer of data.closers) if (closer.requestId) (closersByRequest.get(closer.requestId) ?? closersByRequest.set(closer.requestId, []).get(closer.requestId)!).push(closer);
const userMessages = new Map<string, Json[]>(), agentMessages = new Map<string, Json[]>();
for (const message of data.messages ?? []) {
  const person = typeof message.author === 'string' && message.author.startsWith('user:');
  const map = person && message.role === 'user' ? userMessages : message.role !== 'user' ? agentMessages : undefined;
  if (map) (map.get(message.taskId) ?? map.set(message.taskId, []).get(message.taskId)!).push(message);
}
const actsBy = new Map<string, number[]>();
for (const act of data.acts ?? []) (actsBy.get(act.author) ?? actsBy.set(act.author, []).get(act.author)!).push(act.ts);
const decisionsBy = new Map<string, number[]>();
for (const record of data.records) if (typeof record.by === 'string' && record.by.startsWith('user:') && record.at)
  (decisionsBy.get(record.by) ?? decisionsBy.set(record.by, []).get(record.by)!).push(record.at);

// ── device use per task ─────────────────────────────────────────────────────
const deviceAt = new Map<string, number[]>();
const addDevice = (taskId: string, ts: number) => { if (taskId && ts) (deviceAt.get(taskId) ?? deviceAt.set(taskId, []).get(taskId)!).push(ts); };
for (const use of data.device ?? []) addDevice(use.taskId, use.ts);
for (const row of data.browserLog ?? []) if (row.outcome === 'done') addDevice(row.taskId, row.ts);
const relaySpans = new Map<string, Array<[number, number]>>();
for (const row of data.relayLog ?? []) if (row.taskId && row.connections > (row.refused ?? 0))
  (relaySpans.get(row.taskId) ?? relaySpans.set(row.taskId, []).get(row.taskId)!).push([row.first, row.last]);
const usedAt = new Map<string, number[]>();
for (const row of data.browserLog ?? []) if (row.outcome === 'done' && row.taskId) (usedAt.get(row.taskId) ?? usedAt.set(row.taskId, []).get(row.taskId)!).push(row.ts);
/** How the device was live at `at`: `call` (the agent's person_browser / use_person_computer calls, which may have failed),
 *  `log` (an ok command in the person's browser log), `relay` (a relay row spanning it), or none. */
function deviceEvidence(taskId: string, at: number, since = DEVICE_WINDOW): string | undefined {
  if ((usedAt.get(taskId) ?? []).some((ts) => ts <= at && ts > at - since)) return 'log';
  if ((relaySpans.get(taskId) ?? []).some(([first, last]) => first <= at && at <= last + since)) return 'relay';
  if ((deviceAt.get(taskId) ?? []).some((ts) => ts <= at && ts > at - since)) return 'call';
  return undefined;
}
const deviceLive = (taskId: string, at: number) => deviceEvidence(taskId, at) !== undefined;

// ── classify asks ───────────────────────────────────────────────────────────
type Kind = 'site-lend' | 'action-card' | 'login-use' | 'vault-other' | 'reveal' | 'app-consent' | 'connection' | 'card-spend'
  | 'permission' | 'authorization' | 'turn-on' | 'question' | 'wait' | 'unreached';
interface Ask {
  seq: number; taskId: string; ts: number; kind: Kind; key: string; urgency: Urgency; explicit?: Urgency; person?: string;
  answeredAt?: number; text: string; minutes?: number; identity: boolean; byConstruction: boolean;
}
const IDENTITY: Kind[] = ['site-lend', 'action-card', 'login-use', 'app-consent', 'connection', 'card-spend'];
const urgencyOf = (value: unknown): Urgency | undefined => (['low', 'normal', 'high', 'critical'] as const).find((u) => u === value);
const first = (values: Array<number | undefined>) => values.filter((v): v is number => typeof v === 'number').sort((a, b) => a - b)[0];

const excluded: Record<string, number> = {};
const exclude = (why: string) => { excluded[why] = (excluded[why] ?? 0) + 1; };
const asks: Ask[] = [];
const escalationTimes = new Map<string, number[]>();
for (const raw of data.asks) if (raw.type === 'task.escalated') (escalationTimes.get(raw.taskId) ?? escalationTimes.set(raw.taskId, []).get(raw.taskId)!).push(raw.ts);
const openRequests = (taskId: string, at: number) => data.asks.some((raw) => raw.taskId === taskId && raw.ts < at
  && raw.payload?.requestId && /approval-requested|elicitation-requested|connection\.requested/.test(raw.type)
  && !(closersByRequest.get(raw.payload.requestId) ?? []).some((closer) => closer.ts <= at));

for (const raw of data.asks) {
  const p = raw.payload ?? {};
  if (raw.type === 'spend.requested') continue; // the card asking is spend.approval-requested
  const requestId: string | undefined = typeof p.requestId === 'string' ? p.requestId : undefined;
  let kind: Kind;
  let key: string;
  let byConstruction = false;
  switch (raw.type) {
    case 'credential.approval-requested':
      if (p.site || p.kind === 'site') { kind = 'site-lend'; byConstruction = true; key = `site:${p.site ?? p.addSite}`; }
      else if (p.mode === 'reveal') { kind = 'reveal'; key = `item:${p.itemId}`; }
      else if (p.itemType === 'login' || p.itemType === 'session' || p.itemType === 'card') { kind = 'login-use'; key = `item:${p.itemId}`; }
      else { kind = 'vault-other'; key = `item:${p.itemId}`; }
      break;
    case 'mcp.elicitation-requested': {
      const connection = String(p.connectionId ?? '');
      const site = /\*\*([^*]+)\*\*/.exec(String(p.ask ?? ''))?.[1] ?? connection;
      if (connection.startsWith('browser-site:')) { kind = 'site-lend'; byConstruction = true; key = `site:${site}`; }
      else if (connection.startsWith('browser-')) { kind = 'action-card'; byConstruction = true; key = `card:${site}`; }
      else { kind = 'app-consent'; key = `elicitation:${connection}`; }
      break;
    }
    case 'connection.requested': kind = 'connection'; key = `connection:${p.toolkit ?? p.connectionId}`; break;
    case 'spend.approval-requested': kind = 'card-spend'; key = `spend:${p.merchant ?? p.cardId}`; break;
    case 'permission.approval-requested': kind = 'permission'; key = 'permission'; break;
    case 'authorization.approval-requested': kind = 'authorization'; key = 'authorization'; break;
    case 'relay.approval-requested': if (p.want !== 'online') { exclude('relay request not to turn on'); continue; } kind = 'turn-on'; key = 'turn-on'; break;
    case 'task.escalated': kind = 'question'; key = 'question'; break;
    case 'ask.unreached': if (p.quiet === true) { exclude('unreached, listed quietly'); continue; } kind = 'unreached'; key = 'question'; break;
    case 'view.updated': {
      // The wait that an escalation of the same moment states, or that an open request stands for, is not an ask of its own.
      if ((escalationTimes.get(raw.taskId) ?? []).some((ts) => Math.abs(ts - raw.ts) < 2 * MIN)) { exclude('wait restating an escalation'); continue; }
      if (openRequests(raw.taskId, raw.ts)) { exclude('wait standing for an open request'); continue; }
      kind = 'wait'; key = 'question'; break;
    }
    default: exclude(`other ${raw.type}`); continue;
  }
  const text = [p.ask, p.why, p.detail, p.waitingDetail].filter((v) => typeof v === 'string').join('\n');
  // tavya sets an app question's and a site's card urgency itself (high); elsewhere a stated level is the agent's.
  const explicit = raw.type === 'mcp.elicitation-requested' ? undefined : urgencyOf(p.urgency);
  const stated = urgencyOf(p.urgency);
  const urgency: Urgency = stated ?? (['question', 'wait', 'unreached'].includes(kind) ? 'normal' : 'high');
  // Who it reached, and when they answered.
  let person: string | undefined;
  let answeredAt: number | undefined;
  if (requestId) {
    const record = records.get(requestId);
    const closers = closersByRequest.get(requestId) ?? [];
    const missing = closers.some((closer) => closer.type === 'avatar.decision-missing');
    const decidedBy: string | undefined = record?.by ?? undefined;
    const audience = [...(Array.isArray(p.audience) ? p.audience : []), ...(Array.isArray(p.recipients) ? p.recipients.map((r: string) => r.includes(':') ? r : `user:${r}`) : []),
      ...(p.ownerUserId ? [`user:${p.ownerUserId}`] : [])].map(String);
    const toAvatar = audience.some((a) => a.startsWith('avatar:')) || (Array.isArray(p.avatarRecipients) && p.avatarRecipients.length > 0);
    const closed = first([record?.at, ...closers.filter((c) => /resolved|dismissed|withdrawn|released/.test(c.type)).map((c) => c.ts)]);
    if (decidedBy?.startsWith('user:')) { person = decidedBy; answeredAt = record?.at ?? closed; }
    else if (decidedBy && !missing) { exclude('decided by an agent or Authorizer'); continue; }
    else if (toAvatar && !missing) { exclude(closed ? 'Authorizer\'s, closed without reaching a person' : 'held for an Authorizer'); continue; }
    else {
      person = audience.find((a) => a.startsWith('user:')) ?? personOf(raw.taskId);
      // Closed by someone else (withdrawn, an agent) is not an answer of theirs, but the ask stopped waiting then.
      answeredAt = closed;
    }
  } else {
    const audience: string[] = (Array.isArray(p.audience) ? p.audience : []).map(String);
    person = audience.find((a) => a.startsWith('user:')) ?? personOf(raw.taskId);
    answeredAt = (userMessages.get(raw.taskId) ?? []).find((m) => m.ts > raw.ts)?.ts;
  }
  if (!person) { exclude('no person found'); continue; }
  const minutes = askTimeLimit(text, p.expiresInMinutes);
  asks.push({ seq: raw.seq, taskId: raw.taskId, ts: raw.ts, kind, key, urgency, ...(explicit ? { explicit } : {}), person, ...(answeredAt ? { answeredAt } : {}),
    text, ...(minutes ? { minutes } : {}), identity: IDENTITY.includes(kind), byConstruction });
}
asks.sort((a, b) => a.ts - b.ts);

// ── live flow, cost, rules ──────────────────────────────────────────────────
const personAnsweredOnTask = (ask: Ask) => (userMessages.get(ask.taskId) ?? []).some((m) => m.ts <= ask.ts && m.ts > ask.ts - ANSWER_WINDOW)
  || asks.some((other) => other.taskId === ask.taskId && other.answeredAt && other.answeredAt <= ask.ts && other.answeredAt > ask.ts - ANSWER_WINDOW);
const codeOpen = (ask: Ask) => asks.some((other) => other.taskId === ask.taskId && other.minutes && other.ts <= ask.ts && other.ts + other.minutes * MIN > ask.ts && other !== ask);
interface Row extends Ask { live: boolean; device: boolean; evidence: string; cost: string[]; rule2: boolean; rule3: boolean; rule4: boolean; floor: Urgency; ring: string; local?: number }
const rows: Row[] = asks.map((ask) => {
  const device = ask.byConstruction || deviceLive(ask.taskId, ask.ts);
  const live = device || personAnsweredOnTask(ask) || codeOpen(ask);
  const waited = ask.answeredAt === undefined ? Infinity : ask.answeredAt - ask.ts;
  const cost: string[] = [];
  if (ask.minutes && waited > ask.minutes * MIN) cost.push('code lapsed');
  if (waited > SLOW && ask.kind !== 'action-card' && asks.some((other) => other !== ask && other.taskId === ask.taskId && other.key === ask.key && other.kind === ask.kind
    && other.ts > ask.ts && other.ts < ask.ts + COST_WINDOW && (ask.key !== 'question' || (ask.minutes && other.minutes)))) cost.push('asked again');
  const after = ask.answeredAt ?? ask.ts;
  if (waited > SLOW && (agentMessages.get(ask.taskId) ?? []).some((m) => m.ts > after && m.ts < after + COST_WINDOW && LAPSE.test(String(m.text ?? ''))))
    cost.push('agent said it lapsed');
  const rule2 = ask.identity && device;
  // A turn-on step follows the agent's call that found the device offline: that call is not use (it failed).
  const strictDevice = ['log', 'relay'].includes(deviceEvidence(ask.taskId, ask.ts) ?? '')
    || (deviceAt.get(ask.taskId) ?? []).some((ts) => ts <= ask.ts - 5 * MIN && ts > ask.ts - DEVICE_WINDOW);
  const rule3 = ask.kind === 'turn-on' && (strictDevice || personAnsweredOnTask(ask) || codeOpen(ask));
  const rule4 = !ask.minutes && ask.urgency !== 'critical' && DEADLINE.test(ask.text);
  const floor: Urgency = ask.minutes || rule2 || rule3 ? 'critical' : ask.urgency;
  return { ...ask, live, device, evidence: ask.byConstruction ? 'by construction' : deviceEvidence(ask.taskId, ask.ts) ?? 'none', cost, rule2, rule3, rule4, floor, ring: '' };
});

// ── today's ring policy, replayed per person ────────────────────────────────
const timeZones = data.timeZones ?? {};
const devicesOf = (person: string, at: number) => (data.devices ?? []).some((d) => `user:${d.userId}` === person && d.createdAt <= at);
const localHour = (at: number, zone?: string) => {
  if (!zone) return undefined;
  try { return Number(new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: 'numeric', hourCycle: 'h23' }).format(new Date(at))) % 24; } catch { return undefined; }
};
const ringsOf = new Map<string, number[]>();
function replayRing(row: Row, urgency: Urgency, rings: Map<string, number[]>): string {
  if (urgency !== 'high' && urgency !== 'critical') return `not pushed (${urgency})`;
  const person = row.person!;
  if (!devicesOf(person, row.ts)) return 'no device';
  const zone = timeZones[person.slice(5)];
  const answered = row.answeredAt ?? Infinity;
  const acted = [...(actsBy.get(person) ?? []), ...(decisionsBy.get(person) ?? [])];
  const mine = rings.get(person) ?? rings.set(person, []).get(person)!;
  let now = row.ts;
  for (let step = 0; step < 200; step++) {
    if (answered <= now) return step === 0 ? 'answered first' : 'held, answered before it rang';
    const activeUntil = Math.max(0, ...acted.filter((t) => t <= now && t > now - 2 * MIN).map((t) => t + 2 * MIN));
    const input: RingInput = { urgency, queuedAt: row.ts, now, unread: true, ...(activeUntil ? { activeUntil } : {}),
      quiet: { on: true, ...(zone ? { timeZone: zone } : {}) }, ringsToday: mine.filter((t) => t > now - DAY).length };
    const decision = ringDecision(input);
    if ('ring' in decision) { if (urgency !== 'critical') mine.push(now); return step === 0 ? 'rang at once' : 'rang late'; }
    if ('drop' in decision) return 'dropped (cap)';
    if (decision.why === 'quiet' && answered <= decision.hold) return 'held (quiet), answered first';
    if (decision.why === 'grace' && answered <= decision.hold) return 'held (grace), answered first';
    if (decision.why === 'presence' && answered <= decision.hold) return 'held (presence), answered first';
    now = decision.hold;
  }
  return 'held';
}
for (const row of rows) { row.ring = replayRing(row, row.urgency, ringsOf); row.local = localHour(row.ts, timeZones[row.person!.slice(5)]); }

// ── projected rings of the asks the floor raises (rules 2–3) ──────────────
/**
 * The CEO's ring rules for floor-raised critical asks (not an agent's own critical, not codes):
 * - `plain`: critical as today — rings at once (with a device), unless already answered.
 * - `held`: (a) waits while the person is active on a tavya page (their own acts within 2 min), and rings when they
 *   leave if still unanswered; (b) in quiet hours (22–08, their zone) waits until 08:00 unless they were active in
 *   the last 30 minutes; answered before it would ring → no ring. No grace, no daily cap.
 */
const QUIET_ACTIVE_WINDOW = 30 * MIN;
function projectRing(row: Row, mode: 'plain' | 'held'): number | undefined {
  const person = row.person!;
  if (!devicesOf(person, row.ts)) return undefined;
  const answered = row.answeredAt ?? Infinity;
  if (mode === 'plain') return answered <= row.ts ? undefined : row.ts;
  const zone = timeZones[person.slice(5)];
  const acted = [...(actsBy.get(person) ?? []), ...(decisionsBy.get(person) ?? [])].sort((a, b) => a - b);
  let now = row.ts;
  for (let step = 0; step < 500; step++) {
    if (answered <= now) return undefined;
    const recent = acted.filter((t) => t <= now && t > now - 2 * MIN);
    if (recent.length) { now = Math.max(...recent) + 2 * MIN; continue; }
    const quietEnd = zone ? quietHoursEnd(now, zone) : undefined;
    if (quietEnd && !acted.some((t) => t <= now && t > now - QUIET_ACTIVE_WINDOW)) {
      // Held to 08:00, unless they come to a page meanwhile (then presence decides, as above).
      const next = acted.find((t) => t > now && t < quietEnd);
      now = next ?? quietEnd;
      continue;
    }
    return now;
  }
  return undefined;
}
const atNight = (at: number, person: string) => { const h = localHour(at, timeZones[person.slice(5)]); return h === undefined ? undefined : h >= 22 || h < 8; };
function projection(from: number) {
  const of = promotedNow.filter((r) => r.ts >= from);
  const span = (data.now - from) / DAY;
  const who = [...new Set(rows.filter((r) => r.ts >= from).map((r) => r.person!))];
  const withDev = who.filter((p) => (data.devices ?? []).some((d) => `user:${d.userId}` === p));
  const side = (mode: 'plain' | 'held') => {
    const rings = of.map((r) => ({ r, at: projectRing(r, mode) })).filter((x): x is { r: Row; at: number } => x.at !== undefined);
    const byPerson = new Map<string, number>(), byDay = new Map<string, { n: number; night: number }>();
    for (const { r, at } of rings) {
      byPerson.set(r.person!, (byPerson.get(r.person!) ?? 0) + 1);
      const k = `${r.person}:${Math.floor(at / DAY)}`; const d = byDay.get(k) ?? { n: 0, night: 0 };
      d.n++; if (atNight(at, r.person!)) d.night++; byDay.set(k, d);
    }
    const top = [...byPerson.entries()].sort((a, b) => b[1] - a[1])[0];
    const peak = [...byDay.entries()].filter(([k]) => !top || k.startsWith(`${top[0]}:`)).sort((a, b) => b[1].n - a[1].n)[0];
    const r2 = (x: number) => Math.round(x * 100) / 100;
    return { rings: rings.length, night: rings.filter((x) => atNight(x.at, x.r.person!)).length,
      perPersonPerDay: r2(rings.length / Math.max(1, who.length) / span), perPersonWithDevicePerDay: r2(rings.length / Math.max(1, withDev.length) / span),
      nightPerPersonPerDay: r2(rings.filter((x) => atNight(x.at, x.r.person!)).length / Math.max(1, who.length) / span),
      busiestPerDay: top ? r2(top[1] / span) : 0,
      busiestNightPerDay: top ? r2(rings.filter((x) => x.r.person === top[0] && atNight(x.at, x.r.person!)).length / span) : 0,
      busiestPeakDay: peak ? { day: new Date(Number(peak[0].split(':').pop()) * DAY).toISOString().slice(0, 10), rings: peak[1].n, night: peak[1].night } : undefined,
      lateMinutesMedian: median(rings.map((x) => Math.round((x.at - x.r.ts) / MIN))) };
  };
  return { from: new Date(from).toISOString(), days: Math.round(span * 10) / 10, people: who.length, peopleWithDevice: withDev.length,
    promoted: of.length, withoutHolds: side('plain'), withHolds: side('held') };
}

// ── report ──────────────────────────────────────────────────────────────────
const count = <T>(items: T[], keyOf: (item: T) => string) => {
  const out: Record<string, number> = {};
  for (const item of items) { const k = keyOf(item); out[k] = (out[k] ?? 0) + 1; }
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
};
const median = (values: number[]) => { const s = [...values].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : undefined; };
const minutes = (row: Row) => row.answeredAt === undefined ? undefined : Math.round((row.answeredAt - row.ts) / MIN * 10) / 10;
const night = (row: Row) => row.local === undefined ? 'zone unknown' : row.local >= 22 || row.local < 8 ? 'night' : 'day';
const people = [...new Set(rows.map((row) => row.person!))];
const days = (data.now - data.since) / DAY;
const costly = rows.filter((row) => row.cost.length);
const promoted = rows.filter((row) => (row.rule2 || row.rule3) && row.urgency !== 'critical' && !row.minutes);
const promotedNow = promoted.filter((row) => row.kind !== 'action-card'); // action cards are gone since #1796
const perPersonDay = new Map<string, number>();
for (const row of promotedNow) { const k = `${row.person}:${Math.floor(row.ts / DAY)}`; perPersonDay.set(k, (perPersonDay.get(k) ?? 0) + 1); }
const askDays = new Set(rows.map((row) => `${row.person}:${Math.floor(row.ts / DAY)}`));
const withDevice = people.filter((person) => (data.devices ?? []).some((d) => `user:${d.userId}` === person));
const criticalNow = rows.filter((row) => row.urgency === 'critical' || row.minutes);
const pushSends = (data.pushSends ?? []).filter((send) => send.kind === 'ring' && !send.test);
const receipts = data.receipts ?? [];

const report = {
  window: { from: new Date(data.since).toISOString(), to: new Date(data.now).toISOString(), days: Math.round(days * 10) / 10 },
  excluded,
  reached: { asks: rows.length, people: people.length, peopleWithDevice: withDevice.length, byKind: count(rows, (r) => r.kind),
    byUrgency: count(rows, (r) => r.urgency), timeLimited: rows.filter((r) => r.minutes).length,
    answered: rows.filter((r) => r.answeredAt).length, medianMinutesToAnswer: median(rows.map(minutes).filter((m): m is number => m !== undefined)),
    medianMinutesByKind: Object.fromEntries([...new Set(rows.map((r) => r.kind))].map((k) => [k, median(rows.filter((r) => r.kind === k).map(minutes).filter((m): m is number => m !== undefined))])),
    topPersonShare: Math.round(Math.max(...people.map((p) => rows.filter((r) => r.person === p).length)) / rows.length * 100) },
  ringPolicyToday: { all: count(rows, (r) => r.ring), highAndCritical: count(rows.filter((r) => r.urgency === 'high' || r.urgency === 'critical'), (r) => `${r.urgency}: ${r.ring}`) },
  live: { liveAtAsk: rows.filter((r) => r.live).length, deviceAtAsk: rows.filter((r) => r.device).length, byKind: count(rows.filter((r) => r.device), (r) => r.kind) },
  costly: { asks: costly.length, bySignal: count(costly.flatMap((r) => r.cost.map((c) => ({ c }))), (x) => x.c), byKind: count(costly, (r) => r.kind),
    byUrgency: count(costly, (r) => r.urgency), ring: count(costly, (r) => r.ring),
    caughtBy: count(costly, (r) => r.minutes ? 'rule 1 (time-limited, already critical)' : r.rule2 ? 'rule 2' : r.rule3 ? 'rule 3' : r.rule4 ? 'rule 4 (if the agent sets a deadline)' : 'none'),
    noneByKind: count(costly.filter((r) => !r.minutes && !r.rule2 && !r.rule3 && !r.rule4), (r) => `${r.kind}${r.device ? ' (device live)' : ''}: ${r.cost.join('+')}`),
    excludingActionCards: costly.filter((r) => r.kind !== 'action-card').length,
    caughtByExcludingActionCards: count(costly.filter((r) => r.kind !== 'action-card'), (r) => r.minutes ? 'rule 1 (time-limited, already critical)' : r.rule2 ? 'rule 2' : r.rule3 ? 'rule 3' : r.rule4 ? 'rule 4 (if the agent sets a deadline)' : 'none'),
    tasks: new Set(costly.map((r) => r.taskId)).size,
    tasksExcludingActionCards: new Set(costly.filter((r) => r.kind !== 'action-card').map((r) => r.taskId)).size,
    explicitLower: costly.filter((r) => r.explicit && r.explicit !== 'critical').length,
    explicitLowerByKind: count(costly.filter((r) => r.explicit && r.explicit !== 'critical'), (r) => `${r.kind} at ${r.explicit}`),
    medianMinutes: median(costly.map(minutes).filter((m): m is number => m !== undefined)), unanswered: costly.filter((r) => r.answeredAt === undefined).length },
  rule4Candidates: { asks: rows.filter((r) => r.rule4).length, byKind: count(rows.filter((r) => r.rule4), (r) => r.kind), costly: costly.filter((r) => r.rule4).length },
  extraCritical: {
    promoted: promoted.length, promotedExcludingActionCards: promotedNow.length, byRule: count(promotedNow, (r) => r.rule2 ? `rule 2 · ${r.kind}` : 'rule 3'),
    withoutRelayRows: promotedNow.filter((r) => r.evidence !== 'relay' && !(r.kind === 'turn-on' && (relaySpans.get(r.taskId) ?? []).length && !(deviceAt.get(r.taskId) ?? []).some((ts) => ts <= r.ts - 5 * MIN && ts > r.ts - DEVICE_WINDOW) && !personAnsweredOnTask(r) && !codeOpen(r))).length,
    topPersonDays: [...perPersonDay.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => {
      const day = Number(k.split(':').pop()); const of = promotedNow.filter((r) => `${r.person}:${Math.floor(r.ts / DAY)}` === k);
      return { day: new Date(day * DAY).toISOString().slice(0, 10), n, kinds: count(of, (r) => r.kind), night: of.filter((r) => night(r) === 'night').length, tasks: new Set(of.map((r) => r.taskId)).size }; }),
    evidence: count(promotedNow, (r) => `${r.kind}: ${r.evidence}`),
    turnOn: { all: rows.filter((r) => r.kind === 'turn-on').length, live: rows.filter((r) => r.rule3).length },
    topPersonPerDay: promotedNow.length ? Math.round(Math.max(...people.map((p) => promotedNow.filter((r) => r.person === p).length)) / days * 100) / 100 : 0,
    topPersonPerAskDay: (() => { const top = people.map((p) => [p, promotedNow.filter((r) => r.person === p).length] as const).sort((a, b) => b[1] - a[1])[0];
      if (!top) return 0; const d = new Set(rows.filter((r) => r.person === top[0]).map((r) => Math.floor(r.ts / DAY))).size; return Math.round(top[1] / d * 100) / 100; })(),
    personDays: count([...perPersonDay.values()].map((n) => ({ n })), (x) => `${x.n} a day`),
    byTodayUrgency: count(promotedNow, (r) => r.urgency), byNight: count(promotedNow, night),
    episodes: promotedNow.filter((r, i) => !promotedNow.slice(0, i).some((o) => o.person === r.person && o.taskId === r.taskId && r.ts - o.ts < 10 * MIN)).length,
    answeredWithin2Min: promotedNow.filter((r) => r.answeredAt !== undefined && r.answeredAt - r.ts < 2 * MIN).length,
    perPersonPerDay: Math.round(promotedNow.length / Math.max(1, people.length) / days * 100) / 100,
    perPersonWithDevicePerDay: Math.round(promotedNow.filter((r) => withDevice.includes(r.person!)).length / Math.max(1, withDevice.length) / days * 100) / 100,
    perAskDay: Math.round(promotedNow.length / Math.max(1, askDays.size) * 100) / 100,
    maxPersonDay: Math.max(0, ...perPersonDay.values()), personDaysOver3: [...perPersonDay.values()].filter((n) => n > 3).length,
    topPersonShare: promotedNow.length ? Math.round(Math.max(...people.map((p) => promotedNow.filter((r) => r.person === p).length)) / promotedNow.length * 100) : 0,
    ringsTodayWouldChange: count(promotedNow, (r) => r.ring),
  },
  // --recent <ISO>: the same counts from then (e.g. since a release that changed what asks: #1796's simple permissions, 2026-12-27).
  ...(flagValue('--recent') ? { recent: (() => {
    const from = Date.parse(flagValue('--recent')!); const of = promotedNow.filter((r) => r.ts >= from); const span = (data.now - from) / DAY;
    const who = [...new Set(rows.filter((r) => r.ts >= from).map((r) => r.person!))];
    const byDay = new Map<string, number>(); for (const r of of) { const k = `${r.person}:${Math.floor(r.ts / DAY)}`; byDay.set(k, (byDay.get(k) ?? 0) + 1); }
    return { from: new Date(from).toISOString(), days: Math.round(span * 10) / 10, people: who.length, promoted: of.length, byKind: count(of, (r) => r.kind), byNight: count(of, night),
      perPersonPerDay: Math.round(of.length / Math.max(1, who.length) / span * 100) / 100,
      topPersonPerDay: Math.round(Math.max(0, ...who.map((p) => of.filter((r) => r.person === p).length)) / span * 100) / 100, maxPersonDay: Math.max(0, ...byDay.values()),
      answeredWithin2Min: of.filter((r) => r.answeredAt !== undefined && r.answeredAt - r.ts < 2 * MIN).length,
      // Several asks of one task within 10 minutes share its one notification (tag per task): one alert episode.
      episodes: of.filter((r, i) => !of.slice(0, i).some((o) => o.person === r.person && o.taskId === r.taskId && r.ts - o.ts < 10 * MIN)).length,
      todayRing: count(of, (r) => r.ring),
      criticalTodayPerPersonPerDay: Math.round(rows.filter((r) => r.ts >= from && (r.urgency === 'critical' || r.minutes)).length / Math.max(1, who.length) / span * 100) / 100 };
  })() } : {}),
  projectedRings: { last30Days: projection(data.since), ...(flagValue('--recent') ? { recent: projection(Date.parse(flagValue('--recent')!)) } : {}) },
  criticalToday: { asks: criticalNow.length, perPersonPerDay: Math.round(criticalNow.length / Math.max(1, people.length) / days * 100) / 100 },
  pushLog: { since: pushSends.length ? new Date(Math.min(...pushSends.map((s) => s.at))).toISOString() : undefined,
    byUrgency: count(pushSends, (s) => `${s.urgency}: ${s.openedAt ? 'tapped' : s.dismissedAt ? 'dismissed' : 'neither'}`) },
  receipts: { since: receipts.length ? new Date(Math.min(...receipts.map((r) => r.at))).toISOString() : undefined,
    push: count(receipts.filter((r) => r.surface === 'push'), (r) => `${r.urgency}: ${r.outcome}`),
    other: count(receipts.filter((r) => r.surface !== 'push'), (r) => `${r.surface} ${r.urgency}: ${r.outcome}`) },
};
// --cases: each costly case with short snippets of its words, to check the classification by eye (private: never paste it anywhere).
if (args.includes('--cases')) {
  for (const row of costly) {
    const after = row.answeredAt ?? row.ts;
    const said = (agentMessages.get(row.taskId) ?? []).find((m) => m.ts > after && m.ts < after + COST_WINDOW && LAPSE.test(String(m.text ?? '')));
    const match = said ? LAPSE.exec(String(said.text))! : undefined;
    console.log(JSON.stringify({ task: tasks.get(row.taskId)?.num, ts: new Date(row.ts).toISOString(), kind: row.kind, urgency: row.urgency, explicit: row.explicit,
      minutes: minutes(row), limit: row.minutes, ring: row.ring, cost: row.cost, rules: [row.rule2 && 2, row.rule3 && 3, row.rule4 && 4].filter(Boolean), evidence: row.evidence,
      ask: row.text.replace(/\s+/g, ' ').slice(0, 160), said: match ? String(said!.text).slice(Math.max(0, match.index - 100), match.index + 80).replace(/\s+/g, ' ') : undefined }));
  }
  process.exit(0);
}
if (args.includes('--json')) console.log(JSON.stringify(report, null, 2));
else for (const [section, value] of Object.entries(report)) console.log(`\n## ${section}\n${JSON.stringify(value, null, 1)}`);
