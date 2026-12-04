#!/usr/bin/env python3
"""How OpenCode turns on tavya waited on their model (task #1243), from what
production.sql exports. Read-only: it reads two TSV files.

usage: production.py [dir]   (default /tmp: opencode-prompts.tsv, opencode-events.tsv)

For each OpenCode turn (a `turn.prompt` with provider opencode, its activity
by turnId until the turn's own end), by model and effort:

- how it ended: finished, failed, stopped, or never (a later prompt or now);
- waits on the model: the time between two of the turn's events while no tool
  was running (a tool's `started` without its `completed`/`failed`, until the
  model's next thought or message: some tools never record their end). tavya
  records a thought or a message whole, when it ends, so such a wait is the
  model's whole answer time, thinking included: it says nothing about whether
  the provider streamed meanwhile;
- silent ends: a turn whose last event, with no tool running, came more than
  --silent minutes before the turn ended or was replaced: a model request
  that never answered;
- empty replies: `turn.result` with output "" (#1114), and the longest wait on
  the model before each.
"""
import argparse, collections, csv, json, os, statistics

csv.field_size_limit(10 ** 8)
MIN = 60_000


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('dir', nargs='?', default='/tmp')
    parser.add_argument('--silent', type=float, default=3, help='minutes of silence that count as a silent end')
    parser.add_argument('--long', type=float, default=5, help='minutes of a wait on the model worth listing')
    args = parser.parse_args()
    prompts = [r for r in csv.reader(open(os.path.join(args.dir, 'opencode-prompts.tsv')), delimiter='\t') if len(r) >= 4]
    events = collections.defaultdict(list)
    for r in csv.reader(open(os.path.join(args.dir, 'opencode-events.tsv')), delimiter='\t'):
        if len(r) >= 9:
            task, ts, kind, ident, act, phase, title, turn, detail = r[:9]
            events[task].append(dict(ts=int(ts), type=kind, id=ident, kind=act, phase=phase, title=title, turn=turn, detail=detail))

    turns = []
    for task, ts, model, project in prompts:
        ts, rows = int(ts), events[task]
        start = next((i for i, e in enumerate(rows) if e['ts'] >= ts and e['type'] == 'agent.activity'
                      and e['id'] == 'turn' and e['phase'] == 'started'), None)
        nxt = next((e['ts'] for e in rows if e['type'] == 'turn.prompt' and e['ts'] > ts), None)
        if start is None or (nxt and rows[start]['ts'] > nxt):
            continue  # a prompt whose turn never started (it waited, and the next prompt replaced it)
        turn_id, began = rows[start]['turn'], rows[start]['ts']
        mine = [e for e in rows[start + 1:] if e['type'] == 'agent.activity' and e['turn'] == turn_id]
        end = next((e for e in mine if e['id'] == 'turn' and e['phase'] in ('completed', 'failed', 'stopped')), None)
        result = next((e for e in rows[start + 1:] if e['type'] == 'turn.result' and (not nxt or e['ts'] <= nxt)), None)
        running, last, waits = set(), began, []
        for e in mine:
            if e is end:
                break
            if e['kind'] in ('status', 'turn'):
                continue
            if not running:
                waits.append((e['ts'] - last, f"{e['kind']}:{e['phase']}"))
            if e['kind'] in ('reasoning', 'message'):
                running.clear()  # the model is answering: no tool of its runs now (some never record their end)
            else:
                (running.add if e['phase'] in ('started', 'updated', 'in_progress', 'pending') else running.discard)(e['id'])
            last = e['ts']
        ended_at = end['ts'] if end else nxt
        how = (end['title'] if end else 'never ended') + (f" — {end['detail'][:160]}" if end and end['detail'] else '')
        turns.append(dict(task=task, model=model or '?', how=how, waits=waits, running=bool(running),
                          tail=(ended_at - last) if ended_at and not running else None,
                          empty=bool(result and '"output":""' in result['detail'])))

    print(f'{len(turns)} OpenCode turns that started, in {len({t["task"] for t in turns})} tasks\n')
    print('| Provider · model · effort | Turns | Finished | Failed | Stopped | Never ended | Silent ends | Waits on the model > %g min (longest) | Empty replies |' % args.long)
    print('|---|---|---|---|---|---|---|---|---|')
    by = collections.defaultdict(list)
    for t in turns:
        by[t['model']].append(t)
    for model, ts in sorted(by.items(), key=lambda kv: -len(kv[1])):
        ends = collections.Counter(t['how'].split(' — ')[0] for t in ts)
        waits = [w for t in ts for w, _ in t['waits']]
        silent = [t for t in ts if t['tail'] and t['tail'] > args.silent * MIN]
        long_waits = [w for w in waits if w > args.long * MIN]
        print(f"| {model.replace('|', ' · ').rstrip(' ·')} | {len(ts)} | {ends['Agent finished']} | {ends['Agent turn failed']} | "
              f"{ends['Agent stopped'] + ends['Out of compute']} | {ends['never ended']} | {len(silent)} | "
              f"{len(long_waits)}{f' ({max(long_waits) / MIN:.1f} min)' if long_waits else ''} | {sum(t['empty'] for t in ts)} |")
    print('\nSilent ends (no event, no tool running, for over %g min before the turn ended):' % args.silent)
    for t in turns:
        if t['tail'] and t['tail'] > args.silent * MIN:
            print(f"- {t['task']} {t['model']}: {t['tail'] / MIN:.1f} min, then {t['how'][:200]}")
    print('\nWaits on the model over %g min that were answered:' % args.long)
    for t in turns:
        for w, by_event in t['waits']:
            if w > args.long * MIN:
                print(f"- {t['task']} {t['model']}: {w / MIN:.1f} min, answered by {by_event}; the turn: {t['how'][:120]}")
    print('\nEmpty replies, with the longest wait on the model in their turn:')
    for t in turns:
        if t['empty']:
            longest = max((w for w, _ in t['waits']), default=0)
            print(f"- {t['task']} {t['model']}: longest wait {longest / MIN:.1f} min; {t['how'][:120]}")
    all_waits = sorted(w for t in turns for w, _ in t['waits'])
    if all_waits:
        print(f'\nAll waits on the model: {len(all_waits)}, median {statistics.median(all_waits) / 1000:.1f} s, '
              f'99th percentile {all_waits[int(len(all_waits) * .99)] / 1000:.0f} s, longest {all_waits[-1] / MIN:.1f} min')


if __name__ == '__main__':
    main()
