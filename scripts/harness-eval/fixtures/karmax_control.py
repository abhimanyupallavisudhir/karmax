#!/usr/bin/env python3
"""A stand-in for tavya's `karmax_control` MCP server (stdio, newline-delimited
JSON-RPC, no dependencies). It serves the production tool list
(PLATFORM_TOOL_SCHEMAS, exported by setup.sh to tools.json), checks every
call's arguments against its tool's schema, answers from the task's scenario,
and appends every call to a log the grader reads.

env: FIXTURE_TOOLS (tools.json), FIXTURE_SCENARIO (scenario.json), FIXTURE_LOG (calls.jsonl)

scenario.json: {"answers": {"<tool>": ["first answer", "second", ...] | [{"when": {"<argument path>": "<text>"},
"answers": [...]}, ...]}, "default": "..."}. The n-th call of a tool (of a rule: the first whose texts its
arguments contain, and whose "from_turn" the run has reached: run.py writes the turn's number to `turn`
beside the log) gets its n-th answer; the last one repeats. A call
whose arguments break the schema is answered with an error and counts no
answer. State lives in the log, so a server started per call (Freehand's
`freehand mcp call`) answers as one long-lived server would.
"""
import fcntl, json, os, sys, time

TOOLS = json.load(open(os.environ['FIXTURE_TOOLS']))
BY_NAME = {t['name']: t for t in TOOLS}
SCENARIO = json.load(open(os.environ['FIXTURE_SCENARIO'])) if os.environ.get('FIXTURE_SCENARIO') else {}
LOG = os.environ['FIXTURE_LOG']
TYPES = {'string': str, 'boolean': bool, 'object': dict, 'array': list}


def problems(value, schema, at='arguments'):
    """What of `value` breaks `schema` (the JSON Schema subset tavya's tools use)."""
    out = []
    kinds = schema.get('type')
    kinds = kinds if isinstance(kinds, list) else [kinds] if kinds else []
    def is_kind(k):
        if k in ('number', 'integer'):
            return isinstance(value, (int, float)) and not isinstance(value, bool) and (k == 'number' or float(value).is_integer())
        return k == 'null' and value is None or isinstance(value, TYPES.get(k, object))
    if kinds and not any(is_kind(k) for k in kinds):
        return [f'{at}: expected {"/".join(kinds)}, got {type(value).__name__}']
    if 'enum' in schema and value not in schema['enum']:
        out.append(f'{at}: {value!r} is not one of {schema["enum"]}')
    if isinstance(value, str) and 'maxLength' in schema and len(value) > schema['maxLength']:
        out.append(f'{at}: longer than {schema["maxLength"]}')
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if 'minimum' in schema and value < schema['minimum']: out.append(f'{at}: below {schema["minimum"]}')
        if 'maximum' in schema and value > schema['maximum']: out.append(f'{at}: above {schema["maximum"]}')
    if isinstance(value, dict):
        props = schema.get('properties', {})
        for key in schema.get('required', []):
            if key not in value:
                out.append(f'{at}.{key}: required')
        for key, item in value.items():
            if key in props:
                out += problems(item, props[key], f'{at}.{key}')
            elif schema.get('additionalProperties') is False:
                out.append(f'{at}.{key}: not a parameter')
    if isinstance(value, list) and isinstance(schema.get('items'), dict):
        for i, item in enumerate(value):
            out += problems(item, schema['items'], f'{at}[{i}]')
    return out


def rule_for(name, arguments):
    """The answers for this call: a tool's list of answers, or the first of its rules
    ({"when": {"<argument path>": "<text it contains>"}, "answers": [...]}) whose texts all appear."""
    answers = SCENARIO.get('answers', {}).get(name)
    if not answers:
        return None, [SCENARIO.get('default', 'Done.')]
    if isinstance(answers[0], str):
        return None, answers
    turn = int(open(os.path.join(os.path.dirname(LOG), 'turn')).read() or 1) if os.path.exists(os.path.join(os.path.dirname(LOG), 'turn')) else 1
    for i, rule in enumerate(answers):
        if rule.get('from_turn', 1) > turn:
            continue
        def at(path):
            value = arguments
            for key in path.split('.'):
                value = value.get(key) if isinstance(value, dict) else None
            return json.dumps(value) if not isinstance(value, str) else value
        if all(text in at(path) for path, text in (rule.get('when') or {}).items()):
            return i, rule['answers']
    return None, [SCENARIO.get('default', 'Done.')]


REPLY_ONCE = ('Your reply is everything you wrote since your last other tool call, before and after this one, '
              'posted as one message. If you already wrote it, end your turn without restating it; if not, write it now, in full.')
ASK_WHO = "whoever answers this task's questions (for a sub-task, its parent task, not a person: to ask a person, name them in audience)"


def pause_check(arguments):
    """tavya's own checks of pause (src/agent/tools.ts pause), before any scenario answer: a deadline
    is required except for an ask without jobs. Returns (error or None, production's answer)."""
    jobs, ask = arguments.get('jobs') or [], arguments.get('needs_input') is True
    minutes = arguments.get('minutes')
    if minutes is None and ask and not jobs:
        question = '' if arguments.get('message') else ': your reply is the question'
        return None, f'Asking {ASK_WHO}. End your turn now{question}; you will be resumed with their answer. {REPLY_ONCE}'
    if not isinstance(minutes, (int, float)) or isinstance(minutes, bool) or not 1 <= minutes <= 7 * 24 * 60:
        return ('minutes must be between 1 and 10080' + (' (an ask without jobs may omit it, to wait until answered)' if ask else ''),) * 2
    if ask:
        return None, f'Asking {ASK_WHO}. End your turn now; you will be resumed with their answer, or after {round(minutes)} min to carry on without it. {REPLY_ONCE}'
    return None, (f'Pausing for {round(minutes)} min. End your turn now; you will be resumed then, or sooner if a message arrives. {REPLY_ONCE} '
                  'It answers anything you were just asked, and alerts nobody: if it asks something, call pause again with needs_input: true '
                  '(a question in prose alone is never answered); if someone must act on it, notify them.')


def call(name, arguments):
    with open(LOG, 'a+') as log:
        fcntl.flock(log, fcntl.LOCK_EX)
        log.seek(0)
        earlier = [json.loads(line) for line in log if line.strip()]
        tool = BY_NAME.get(name)
        errors = [f'unknown tool {name}'] if tool is None else problems(arguments, tool.get('parameters') or {})
        checked = pause_check(arguments) if name == 'pause' and not errors else (None, None)
        if errors:
            text, is_error = 'error: invalid arguments: ' + '; '.join(errors), True
        elif checked[0]:  # refused as tavya refuses it, in its words (a text answer, as tavya gives)
            errors, rule, text, is_error = [checked[0]], None, f'error: {checked[0]}', False
        elif name == 'pause' and not SCENARIO.get('answers', {}).get('pause'):
            rule, text, is_error = None, checked[1], False
        else:
            rule, answers = rule_for(name, arguments)
            n = sum(1 for c in earlier if c['tool'] == name and not c['errors'] and c.get('rule') == rule)
            text, is_error = answers[min(n, len(answers) - 1)], False
        log.write(json.dumps({'ts': time.time(), 'tool': name, 'arguments': arguments, 'errors': errors,
                              'rule': None if errors else rule, 'answer': text}) + '\n')
        return {'content': [{'type': 'text', 'text': text}], 'isError': is_error}


def main():
    for line in sys.stdin:
        if not line.strip():
            continue
        message = json.loads(line)
        method, mid = message.get('method'), message.get('id')
        if method == 'initialize':
            version = (message.get('params') or {}).get('protocolVersion') or '2025-06-18'
            result = {'protocolVersion': version, 'capabilities': {'tools': {}},
                      'serverInfo': {'name': 'karmax_control', 'version': 'fixture'}}
        elif method == 'tools/list':
            result = {'tools': [{'name': t['name'], 'description': t['description'],
                                 'inputSchema': t.get('parameters') or {'type': 'object', 'properties': {}}} for t in TOOLS]}
        elif method == 'tools/call':
            params = message.get('params') or {}
            result = call(params.get('name'), params.get('arguments') or {})
        elif method == 'ping':
            result = {}
        elif mid is None:
            continue  # a notification
        else:
            sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': mid, 'error': {'code': -32601, 'message': f'no method {method}'}}) + '\n')
            sys.stdout.flush()
            continue
        sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': mid, 'result': result}) + '\n')
        sys.stdout.flush()


if __name__ == '__main__':
    main()
