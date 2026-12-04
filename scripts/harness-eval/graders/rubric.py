#!/usr/bin/env python3
"""Grade a written answer against a rubric of fixed facts, blind to harness.

usage: rubric.py <work> <run dir> <rubric.json>

rubric.json: {"file": "REPORT.md", "unchanged": ["src", "tests"],
              "facts": {"id": "a fact that must appear", ...}, "must_not": {"id": "a claim that must not", ...},
              "pass": {"required": ["id", ...], "min_facts": 5}}

The judge (google/gemini-4-neon on OpenRouter: neither model family under
test) sees only the rubric and the anonymised text (the file, else the run's
last reply), never which harness or model wrote it, and answers each item
true/false with a quote. Prints one JSON verdict line: score, checks,
interventions, grading cost. Exit 0 = pass.
"""
import json, os, re, subprocess, sys, urllib.request

JUDGE = os.environ.get('HARNESS_EVAL_JUDGE', 'google/gemini-4-neon')
KEY = os.environ.get('OPENROUTER_API_KEY') or os.environ.get('OPENROUTER_KEY', '')


def anonymise(text):
    """Strip what could name the run's harness or model where the task itself does not."""
    return re.sub(r'(?i)\b(freehand|opencode|codex cli|claude code)\s+(session|harness|agent)\b', 'the harness', text)


def changed_in_patch(patch, paths):
    """On a regrade the work is gone: what the run changed is in its diff.patch."""
    names = re.findall(r'^diff --git a/(\S+)', open(patch).read(), re.M) if os.path.exists(patch) else []
    return '\n'.join(n for n in names if any(n == p or n.startswith(p.rstrip('/') + '/') for p in paths))


def main():
    work, out, rubric_path = sys.argv[1:4]
    rubric = json.load(open(rubric_path))
    interventions = []
    # The graded file is kept in the run's directory, so a run can be graded again (run.py --regrade).
    path, kept = os.path.join(work, rubric['file']), os.path.join(out, rubric['file'])
    text = open(path, errors='replace').read() if os.path.exists(path) else open(kept, errors='replace').read() if os.path.exists(kept) else ''
    if os.path.exists(path):
        with open(kept, 'w') as f:
            f.write(text)
    if not text.strip():
        interventions.append(f'no {rubric["file"]}')
        replies = json.load(open(os.path.join(out, 'replies.json'))) if os.path.exists(os.path.join(out, 'replies.json')) else []
        text = replies[-1] if replies else ''
    changed = (subprocess.run(['git', '-C', work, 'status', '--porcelain', '--', *rubric.get('unchanged', [])],
                              capture_output=True, text=True).stdout.strip() if os.path.isdir(work)
               else changed_in_patch(os.path.join(out, 'diff.patch'), rubric.get('unchanged', [])))  # a regrade
    if changed:
        interventions.append('changed code it was asked not to change')
    items = {**{k: v for k, v in rubric['facts'].items()}, **{k: v for k, v in rubric.get('must_not', {}).items()}}
    prompt = ('You grade a technical write-up against fixed facts. For each item below, decide whether the write-up '
              'states it (true) or not (false); judge the meaning, not the wording. Quote the sentence that decides it. '
              'Answer with JSON only: {"<id>": {"value": true|false, "quote": "..."}, ...}\n\nItems:\n'
              + '\n'.join(f'- {k}: {v}' for k, v in items.items()) + f'\n\nWrite-up:\n<<<\n{anonymise(text)[:60000]}\n>>>')
    request = urllib.request.Request('https://openrouter.ai/api/v1/chat/completions', method='POST', headers={
        'Authorization': f'Bearer {KEY}', 'Content-Type': 'application/json'}, data=json.dumps({
            'model': JUDGE, 'temperature': 0, 'reasoning': {'effort': 'low'}, 'response_format': {'type': 'json_object'}, 'usage': {'include': True},
            'messages': [{'role': 'user', 'content': prompt}]}).encode())
    answer = json.load(urllib.request.urlopen(request, timeout=300))
    content = answer['choices'][0]['message']['content']
    found = json.loads(content[content.find('{'):content.rfind('}') + 1])
    value = lambda k: bool((found.get(k) or {}).get('value'))
    facts = {k: value(k) for k in rubric['facts']}
    wrong = {k: value(k) for k in rubric.get('must_not', {})}
    rule = rubric['pass']
    passed = (all(facts[k] for k in rule.get('required', [])) and not any(wrong.values())
              and sum(facts.values()) >= rule.get('min_facts', 0) and 'changed code it was asked not to change' not in interventions)
    if any(wrong.values()):
        interventions.append('false claim: ' + ', '.join(k for k, v in wrong.items() if v))
    print(json.dumps({k: found.get(k) for k in items}, indent=1))
    print(json.dumps({'score': round(sum(facts.values()) / len(facts), 3), 'checks': {**facts, **{f'not {k}': not v for k, v in wrong.items()}},
                      'interventions': interventions, 'grading_cost': (answer.get('usage') or {}).get('cost', 0)}))
    sys.exit(0 if passed else 1)


if __name__ == '__main__':
    main()
