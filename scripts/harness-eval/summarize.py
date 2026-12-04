#!/usr/bin/env python3
"""Tabulate run.py's results: per model, each harness's pass rate, $ per run at
list price, minutes, tokens, model calls and interventions (with the spread
over repetitions), then per task, then the tool-use scenarios' plumbing.

usage: summarize.py [results.jsonl …]   (default: runs/ as run.py writes it)
       summarize.py --export results/<date>.jsonl   (one line per run, for the record)
"""
import glob, json, os, statistics, sys
from collections import defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
FAMILY = {'claude-opus-5-5': 'Claude Opus 5.5', 'gpt-6.2-astra': 'GPT-6.2 Astra', 'gemini-4-neon': 'Gemini 4 Neon'}
HARNESS = {'claude': 'Claude Code', 'codex': 'Codex', 'opencode': 'OpenCode', 'freehand': 'Freehand'}


def family(model):
    return FAMILY.get(model.rsplit('/', 1)[-1], model.rsplit('/', 1)[-1])


def load(paths):
    if not paths:
        runs = os.environ.get('HARNESS_EVAL_RUNS', os.path.join(HERE, 'runs'))
        found = [json.load(open(p)) for p in sorted(glob.glob(f'{runs}/*/*/*/result.json'))]
        return [r for r in found if not r.get('placeholder')]
    return [json.loads(line) for p in paths for line in open(p) if line.strip()]


def spread(values, fmt):
    if not values:
        return '—'
    mean = statistics.mean(values)
    return fmt(mean) + (f' ({fmt(min(values))}–{fmt(max(values))})' if len(values) > 1 and min(values) != max(values) else '')


def tokens(r):
    t = r['tokens']
    return t['input'] + t['cache_read'] + t['cache_write'] + t.get('cache_write_1h', 0) + t['output']


def sequence_right(r):
    """A tool scenario's checks of the tavya calls alone (tools-pr's hidden test of the code left out)."""
    return all(v for k, v in (r.get('checks') or {}).items() if k != 'fix_passes_hidden_test') and bool(r.get('checks'))


def remaining(r):
    """A run's interventions that tavya's adapter still needs a person for (run.py fixed_later)."""
    fixed = list(r.get('fixed_later') or [])
    return [i for i in r['interventions'] if not (i in fixed and not fixed.remove(i))]


def table(rows, title):
    print(f'\n### {title}\n')
    print('| Harness | Passed | $ per run | Minutes | Tokens (k): uncached in / cached in / out | Model calls | Interventions (after c0085ecf) |')
    print('|---|---|---|---|---|---|---|')
    for harness, runs in rows:
        n = len(runs)
        inter = sum(bool(r['interventions']) for r in runs)
        still = sum(bool(remaining(r)) for r in runs)
        k = lambda key: statistics.mean(r['tokens'][key] for r in runs) / 1000
        cached = statistics.mean(r['tokens']['cache_read'] for r in runs) / 1000
        written = statistics.mean(r['tokens']['cache_write'] + r['tokens'].get('cache_write_1h', 0) for r in runs) / 1000
        print(f"| {HARNESS.get(harness, harness)} | {sum(r['passed'] for r in runs)}/{n} | {spread([r['cost'] for r in runs], lambda v: f'{v:.3f}')} "
              f"| {spread([r['seconds'] / 60 for r in runs], lambda v: f'{v:.1f}')} "
              f"| {k('input') + written:.0f} / {cached:.0f} / {k('output'):.1f} "
              f"| {spread([r['model_calls'] for r in runs], lambda v: f'{v:.0f}')} | {inter}/{n} ({still}/{n}) |")


def main():
    args = sys.argv[1:]
    if args[:1] == ['--export']:
        results = load([])
        os.makedirs(os.path.dirname(os.path.abspath(args[1])), exist_ok=True)
        with open(args[1], 'w') as f:
            for r in sorted(results, key=lambda r: (r['task'], r['model'], r['harness'], r['rep'])):
                f.write(json.dumps(r) + '\n')
        print(f'{len(results)} runs → {args[1]}')
        return
    results = load(args)
    if not results:
        raise SystemExit('no results')
    spent = sum(r['cost'] + (r.get('grading_cost') or 0) for r in results)
    aside = [json.load(open(p)) for d in ('runs-pilot', 'runs-void') for p in glob.glob(f'{HERE}/{d}/*/*/*/result.json')]
    if aside:
        print(f"set aside (pilots, voided runs): {len(aside)} runs, ${sum(r['cost'] + (r.get('grading_cost') or 0) for r in aside):.2f}")
    print(f"{len(results)} runs; model spend ${sum(r['cost'] for r in results):.2f} + grading ${sum(r.get('grading_cost') or 0 for r in results):.2f} = ${spent:.2f}")
    by_family = defaultdict(lambda: defaultdict(list))
    for r in results:
        by_family[family(r['model'])][r['harness']].append(r)
    order = ['claude', 'codex', 'opencode', 'freehand']
    for fam, harnesses in by_family.items():
        # Compare on the tasks every harness of this model ran.
        common = set.intersection(*[{r['task'] for r in runs} for runs in harnesses.values()])
        table([(h, [r for r in harnesses[h] if r['task'] in common]) for h in order if h in harnesses],
              f'{fam} — all tasks ({", ".join(sorted(common))})')
        print(f'\nPer task (passed/runs, mean $):\n')
        tasks = sorted(common)
        print('| Harness | ' + ' | '.join(tasks) + ' |')
        print('|---|' + '---|' * len(tasks))
        for h in order:
            if h not in harnesses:
                continue
            cells = []
            for t in tasks:
                runs = [r for r in harnesses[h] if r['task'] == t]
                cells.append(f"{sum(r['passed'] for r in runs)}/{len(runs)} ${statistics.mean(r['cost'] for r in runs):.2f}")
            print(f'| {HARNESS[h]} | ' + ' | '.join(cells) + ' |')
        tools = sorted(t for t in common if t.startswith('tools-'))
        if tools:
            print(f'\nTool use ({", ".join(tools)}):\n')
            print('| Harness | Passed | Tool sequence right | tavya calls per run | Invalid-argument calls | Lookups per run (ToolSearch / `mcp tools`) '
                  '| Failed tavya-tool attempts | Model calls per run | Tokens per run (k) | $ per run |')
            print('|---|---|---|---|---|---|---|---|---|---|')
            for h in order:
                if h not in harnesses:
                    continue
                runs = [r for r in harnesses[h] if r['task'] in tools]
                mean = lambda f: statistics.mean(f(r) for r in runs)
                print(f"| {HARNESS[h]} | {sum(r['passed'] for r in runs)}/{len(runs)} | {sum(sequence_right(r) for r in runs)}/{len(runs)} "
                      f"| {mean(lambda r: len(r.get('tavya_calls') or [])):.1f} | {sum(r.get('invalid_calls') or 0 for r in runs)} "
                      f"| {mean(lambda r: r['lookups']):.1f} | {sum(r.get('tavya_errors') or 0 for r in runs)} | {mean(lambda r: r['model_calls']):.1f} "
                      f"| {mean(tokens) / 1000:.0f} | {mean(lambda r: r['cost']):.3f} |")
        print('\nInterventions:\n')
        for h in order:
            for r in sorted(harnesses.get(h, []), key=lambda r: (r['task'], r['rep'])):
                if r['interventions']:
                    fixed = r.get('fixed_later') or []
                    note = f" (fixed in c0085ecf: {'; '.join(fixed)})" if fixed else ''
                    print(f"- {HARNESS[h]} · {r['task']} r{r['rep']}: {'; '.join(r['interventions'])}{note}")


if __name__ == '__main__':
    main()
