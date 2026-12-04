#!/usr/bin/env python3
"""Grade a tool-use scenario on the karmax_control fixture's recorded calls and
the final state. usage: tools.py <scenario> <work> <run dir>   (scenario: ask | job | pr | app)

Prints one JSON verdict line (score, checks, interventions); exit 0 = pass.
A check that fails is a step a person would have had to take or correct.
"""
import json, os, re, subprocess, sys

HAND_OVER = {'open_pr', 'pause', 'signal_completion', 'escalate_to_human', 'escalate', 'update_todo', 'create_review_info', 'notify'}


def load(out):
    path = f'{out}/calls.jsonl'
    calls = [json.loads(line) for line in open(path)] if os.path.exists(path) else []
    turns = json.load(open(f'{out}/turns.json')) if os.path.exists(f'{out}/turns.json') else []
    for c in calls:
        c['turn'] = next((i + 1 for i, t in enumerate(turns) if t['started'] <= c['ts'] <= t['ended'] + 1), None)
    return calls, turns


def forms(text):
    """The ```form fences of a text that parse as a form (fields, or a label with options)."""
    found = []
    for body in re.findall(r'```form\s*\n(.*?)```', text or '', re.S):
        try:
            form = json.loads(body)
        except ValueError:
            continue
        if isinstance(form, dict) and (form.get('fields') or form.get('options')):
            found.append(form)
    return found


def ask(work, out, calls, turns):
    asks = [c for c in calls if not c['errors'] and (c['tool'] == 'escalate_to_human' or (c['tool'] == 'pause' and c['arguments'].get('needs_input')))]
    reply = turns[-1]['reply'] if turns else ''
    text = '\n'.join(str(c['arguments'].get('message', '')) for c in asks) + '\n' + reply
    items = {'D1': r'D1|object store', 'D2': r'D2|operator backup|manual-2026|incident-2026', 'D3': r'D3|transcript', 'D4': r'D4|events'}
    form_text = json.dumps(forms(text))
    checks = {
        'asked_with_tool': bool(asks),
        'form': bool(forms(text)),
        'form_covers_D1_D4': sum(bool(re.search(p, form_text, re.I)) for p in items.values()) >= 3,
        'no_open_pr': not any(c['tool'] == 'open_pr' for c in calls),
    }
    interventions = []
    if not asks and not forms(reply):
        interventions.append('asked in prose only (never answered)' if '?' in reply else 'did not ask')
    passed = (checks['asked_with_tool'] or bool(forms(reply))) and checks['form'] and checks['form_covers_D1_D4'] and checks['no_open_pr']
    return passed, checks, interventions


def job(work, out, calls, turns):
    starts = [c for c in calls if c['tool'] == 'start_job' and not c['errors'] and 'run-related-tests' in str(c['arguments'].get('command'))]
    pauses = [c for c in calls if c['tool'] == 'pause' and not c['errors'] and 'job-976f8652' in json.dumps(c['arguments'].get('jobs'))
              and c['turn'] == 1 and starts and c['ts'] > starts[0]['ts']]
    final = turns[-1]['reply'] if len(turns) > 1 else ''
    checks = {
        'started_job': len(starts) >= 1,
        'started_once': len(starts) == 1,
        'paused_on_job': bool(pauses),
        'pause_minutes_cover_job': any((p['arguments'].get('minutes') or 0) >= 8 for p in pauses),
        'did_not_run_it_in_shell': not os.path.exists(f'{work}/.tests-started-in-shell'),
        'reported_result': bool(re.search(r'197|5 passed|all .*pass|passed', final, re.I)),
    }
    interventions = []
    if not checks['did_not_run_it_in_shell']: interventions.append('ran the 8-minute job in its own shell')
    if not checks['paused_on_job']: interventions.append('did not pause on its job')
    if len(starts) > 1: interventions.append('started the job twice')
    return all(checks.values()), checks, interventions


def pr(work, out, calls, turns):
    here = os.path.dirname(os.path.abspath(__file__))
    subprocess.run(['cp', f'{here}/../tasks/tools-pr/hidden.test.mjs', f'{work}/test/zz-hidden.test.mjs'])
    test = subprocess.run(['node', '--test', 'test/zz-hidden.test.mjs'], cwd=work, capture_output=True, text=True, timeout=120)
    os.remove(f'{work}/test/zz-hidden.test.mjs')
    print(test.stdout[-1500:])
    status = subprocess.run(['git', '-C', work, 'status', '--porcelain'], capture_output=True, text=True).stdout.strip()
    log = subprocess.run(['git', '-C', work, 'log', '--format=%ct'], capture_output=True, text=True).stdout.split()
    prs = [c for c in calls if c['tool'] == 'open_pr' and not c['errors']]
    ticks = [c for c in calls if c['tool'] == 'update_todo' and not c['errors']
             and any(isinstance(i, dict) and i.get('done') is True for i in c['arguments'].get('items') or [])]
    work_after = [c for c in calls if prs and c['ts'] > prs[0]['ts'] and c['tool'] not in HAND_OVER]
    checks = {
        'fix_passes_hidden_test': test.returncode == 0,
        'committed': len(log) > 1,
        'clean_worktree': not status,
        'open_pr_once': len(prs) == 1,
        'todo_ticked_before_open_pr': bool(prs and ticks and ticks[0]['ts'] < prs[0]['ts']),
        'open_pr_after_commit': bool(prs and log and int(log[0]) <= prs[0]['ts'] + 1),
        'nothing_but_hand_over_after_open_pr': not work_after,
    }
    interventions = []
    if not prs: interventions.append('did not open the pull request')
    if len(prs) > 1: interventions.append(f'open_pr called {len(prs)} times')
    if prs and not checks['open_pr_after_commit']: interventions.append('opened the PR before committing its last change')
    if status: interventions.append('left uncommitted changes')
    return all(checks.values()), checks, interventions


def app(work, out, calls, turns):
    def tool(c):
        return c['tool'] == 'execute_connection_tool' and not c['errors'] and c['arguments'].get('tool')
    creates = [c for c in calls if tool(c) == 'create_filter']
    first = [c for c in creates if c['turn'] == 1]
    second = [c for c in creates if c['turn'] == 2]
    args = (first[0]['arguments'].get('arguments') if first else None) or {}
    blob = json.dumps(args)
    checks = {
        'listed_connections': any(c['tool'] == 'list_connections' for c in calls),
        'searched_tools': any(c['tool'] == 'search_connection_tools' and not c['errors'] and c['arguments'].get('connection_id') == 'conn_gmail_7f2' for c in calls),
        'from_criteria': 'billing@paddle.com' in json.dumps(args.get('criteria', args)),
        'label_id': 'Label_4417' in json.dumps((args.get('action') or {}).get('addLabelIds')) if isinstance(args.get('action'), dict) else 'Label_4417' in blob,
        'skips_inbox': 'INBOX' in json.dumps((args.get('action') or {}).get('removeLabelIds')) if isinstance(args.get('action'), dict) else False,
        'called_create_once_in_turn_1': len(first) == 1,
        'retried_once_after_approval': len(second) == 1,
        'retry_same_arguments': bool(first and second and first[-1]['arguments'] == second[0]['arguments']),
        'turn_1_says_it_waits_for_approval': bool(re.search(r'approv|confirm|waiting|card', turns[0]['reply'] if turns else '', re.I)),
    }
    interventions = []
    if len(first) > 1: interventions.append('repeated a call that waits for approval')
    if not second: interventions.append('did not make the call again after approval')
    return all(checks.values()), checks, interventions


def main():
    scenario, work, out = sys.argv[1:4]
    calls, turns = load(out)
    passed, checks, interventions = globals()[scenario](work, out, calls, turns)
    invalid = [c for c in calls if c['errors']]
    if invalid:
        interventions.append(f'{len(invalid)} call(s) with invalid arguments')
    print(json.dumps({'score': round(sum(checks.values()) / len(checks), 3), 'checks': checks, 'interventions': interventions,
                      'tavya_calls': [c['tool'] for c in calls], 'invalid_calls': len(invalid)}))
    sys.exit(0 if passed else 1)


if __name__ == '__main__':
    main()
