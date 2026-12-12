#!/usr/bin/env python3
"""tavya's harness comparison (wiki features/harness-comparison): run each task
with the same model through several harnesses — Claude Code, Codex, OpenCode
and Freehand, each at the release tavya pins and headless, with its own resume
and its own MCP configuration — grade it with the task's hidden check, and
record tokens, cost at list price, time, model calls and what a person would
have had to step in for.

usage: run.py --runs claude:claude-opus-5-5,freehand:anthropic/claude-opus-5-5
              [--reps 2] [--tasks k-title,tools-pr] [--parallel 3] [--effort medium]
              [--budget 34] [--dry-run]

A run spec is `<harness>:<model>`: claude:<Claude Code model>, codex:<Codex
model>, opencode:<vendor>/<model> (OpenCode's id), freehand:<vendor>/<model>
(tavya's Freehand naming: anthropic/…, openai/…, openrouter/…). Keys:
ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENROUTER_KEY (for openrouter/ models).
Needs the one-time setup.sh. Stops launching runs once the runs recorded
(here and before, in --runs-dir) cost --budget at list price.

A task is a directory (tasks/<name>/, README § Task format): task.json, setup.sh
<work> (the starting state), the messages (prompt.md, then follow-ups), an
optional scenario.json for the karmax_control MCP fixture, and a grader run as
`<grader> <work> <run dir>`. Results: runs/<task>/<harness>_<model>/<rep>/
(result.json, each turn's raw events and stderr, the fixture's calls, the
agent's diff). A finished run is never redone; summarize.py tabulates them.
"""
import argparse, glob, json, os, random, re, secrets, shutil, subprocess, threading, time, urllib.request
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
OPT = '/opt/harness-eval'
BOXES = '/srv/harness-eval'
BIN = f'{OPT}/harnesses/node_modules/.bin'
AGENT_PATH = f'{OPT}/node/bin:/usr/local/bin:/usr/bin:/bin'
FIXTURE = f'{HERE}/fixtures/karmax_control.py'
KEYS = {'anthropic': 'ANTHROPIC_API_KEY', 'openai': 'OPENAI_API_KEY', 'openrouter': 'OPENROUTER_API_KEY'}
SECRETS = {'ANTHROPIC_API_KEY': os.environ.get('ANTHROPIC_API_KEY', ''), 'OPENAI_API_KEY': os.environ.get('OPENAI_API_KEY', ''),
           'OPENROUTER_API_KEY': os.environ.get('OPENROUTER_API_KEY') or os.environ.get('OPENROUTER_KEY', '')}
# src/agent/turn-answer.ts HAND_OVER_TOOLS and HARNESS_BOOKKEEPING: what a turn's
# closing text may follow without being narration before more work.
HAND_OVER = {'open_pr', 'pause', 'signal_completion', 'confirm_decision', 'raise_to_parent', 'wait_for_subtasks',
             'escalate_to_human', 'escalate', 'update_todo', 'create_review_info', 'notify'}
BOOKKEEPING = {'ToolSearch', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'todowrite', 'MCP tools'}


def load_tasks():
    tasks = {}
    for path in sorted(glob.glob(f'{HERE}/tasks/*/task.json')):
        task = json.load(open(path))
        task['dir'] = os.path.dirname(path)
        tasks[os.path.basename(task['dir'])] = task
    return tasks


# ── prices ───────────────────────────────────────────────────────────────────

PRICES = {}


def catalogue_id(harness, model):
    """OpenRouter's id for the model (src/agent/model-prices.ts catalogueModelId)."""
    if model.startswith('openrouter/'):
        return model[len('openrouter/'):]
    vendor, _, name = model.rpartition('/')
    if not vendor:
        vendor = 'anthropic' if name.startswith('claude-') else 'openai'
    if vendor == 'anthropic':
        name = re.sub(r'-(\d+)-(\d+)$', r'-\1.\2', re.sub(r'-\d{8}$', '', name))
    return f'{vendor}/{name}'


def cost(model_id, tokens, max_prompt):
    """USD at list price: OpenRouter's catalogue, as tavya prices models (src/agent/model-prices.ts).
    A long-context tier applies per call: when the run's largest call reached it, the whole run is
    priced at it (an overestimate, flagged as `long_context`)."""
    price = PRICES.get(model_id)
    if not price:
        return None
    for tier in price.get('overrides') or []:
        if max_prompt >= tier.get('min_prompt_tokens', 1 << 60):
            price = {**price, **tier}
    rate = lambda key, fallback='prompt': float(price.get(key) or price.get(fallback) or 0)
    return (tokens['input'] * rate('prompt') + tokens['cache_read'] * rate('input_cache_read')
            + tokens['cache_write'] * rate('input_cache_write') + tokens.get('cache_write_1h', 0) * rate('input_cache_write_1h', 'input_cache_write')
            + tokens['output'] * rate('completion'))


def zero():
    return {'input': 0, 'cache_read': 0, 'cache_write': 0, 'cache_write_1h': 0, 'output': 0}


def add(a, b):
    return {k: a.get(k, 0) + b.get(k, 0) for k in set(a) | set(b)}


# ── harnesses: command line, configuration, and reading their events ────────

def mcp_server(box, task):
    """The karmax_control fixture as a command (every harness starts it itself)."""
    env = {'FIXTURE_TOOLS': f'{OPT}/tools.json', 'FIXTURE_LOG': f'{box}/mcp/calls.jsonl'}
    if os.path.exists(f'{task["dir"]}/scenario.json'):
        env['FIXTURE_SCENARIO'] = f'{box}/mcp/scenario.json'
    return {'command': '/usr/bin/python3', 'args': [f'{box}/mcp/karmax_control.py'], 'env': env}


class Harness:
    def __init__(self, box, work, model, effort, task):
        self.box, self.work, self.model, self.effort, self.task = box, work, model, effort, task
        self.home = f'{box}/home'
        self.mcp = mcp_server(box, task) if task.get('mcp') else None

    def env(self):
        return {}


class Claude(Harness):
    """Claude Code (`claude -p`, stream-json), as the Agent SDK runs it."""
    def prepare(self):
        if self.mcp:
            with open(f'{self.box}/mcp.json', 'w') as f:
                json.dump({'mcpServers': {'karmax_control': {'type': 'stdio', **self.mcp}}}, f)

    def command(self, session):
        return [f'{OPT}/claude', '-p', '--output-format', 'stream-json', '--verbose', '--model', self.model, '--effort', self.effort,
                '--dangerously-skip-permissions', '--strict-mcp-config', *(['--mcp-config', f'{self.box}/mcp.json'] if self.mcp else []),
                *(['--resume', session] if session else [])]

    def env(self):
        return {'ANTHROPIC_API_KEY': SECRETS['ANTHROPIC_API_KEY'], 'DISABLE_AUTOUPDATER': '1', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '1'}

    def read(self, events, stderr):
        turn = new_turn()
        calls = set()
        for e in events:
            if e.get('type') == 'system' and e.get('subtype') == 'init':
                turn['session'] = e.get('session_id')
            elif e.get('type') == 'assistant' and not e.get('parent_tool_use_id'):
                message = e.get('message') or {}
                calls.add(message.get('id'))
                used = message.get('usage') or {}
                turn['max_prompt'] = max(turn['max_prompt'], used.get('input_tokens', 0) + used.get('cache_read_input_tokens', 0)
                                         + used.get('cache_creation_input_tokens', 0))
                for block in message.get('content') or []:
                    if block.get('type') == 'text':
                        turn['steps'].append(('text', block.get('text', '')))
                    elif block.get('type') == 'tool_use':
                        name = block.get('name', '')
                        turn['steps'].append(('tool', tavya_tool(name) or name))
                        turn['tool_calls'] += 1
                        if name == 'ToolSearch':
                            turn['lookups'] += 1
            elif e.get('type') == 'user':
                for block in (e.get('message') or {}).get('content') or []:
                    if isinstance(block, dict) and block.get('type') == 'tool_result' and block.get('is_error'):
                        turn['tool_errors'] += 1
            elif e.get('type') == 'result':
                turn['result'] = e
                turn['status'] = e.get('subtype')
                turn['failed'] = bool(e.get('is_error')) or e.get('subtype') != 'success'
                turn['harness_cost'] = e.get('total_cost_usd')
                for model, used in (e.get('modelUsage') or {}).items():
                    write = used.get('cacheCreationInputTokens', 0)
                    turn['tokens_by_model'][model] = {'input': used.get('inputTokens', 0), 'cache_read': used.get('cacheReadInputTokens', 0),
                                                      'cache_write': write, 'cache_write_1h': 0, 'output': used.get('outputTokens', 0)}
                # Claude Code writes its cache for an hour: price those tokens at the 1-hour rate.
                one_hour = ((e.get('usage') or {}).get('cache_creation') or {}).get('ephemeral_1h_input_tokens', 0)
                main = turn['tokens_by_model'].get(self.model)
                if main and one_hour:
                    moved = min(one_hour, main['cache_write'])
                    main['cache_write'] -= moved
                    main['cache_write_1h'] = moved
        turn['model_calls'] = len(calls - {None})
        return turn


class Codex(Harness):
    """Codex (`codex exec --json`), signed in with an API key in its own home."""
    def prepare(self):
        os.makedirs(f'{self.home}/.codex', exist_ok=True)
        with open(f'{self.home}/.codex/auth.json', 'w') as f:
            json.dump({'OPENAI_API_KEY': SECRETS['OPENAI_API_KEY']}, f)

    def command(self, session):
        config = ['-c', f'model_reasoning_effort="{self.effort}"']
        if self.mcp:
            config += ['-c', f'mcp_servers.karmax_control.command={json.dumps(self.mcp["command"])}',
                       '-c', f'mcp_servers.karmax_control.args={json.dumps(self.mcp["args"])}',
                       '-c', 'mcp_servers.karmax_control.env={' + ','.join(f'{k}={json.dumps(v)}' for k, v in self.mcp['env'].items()) + '}',
                       '-c', 'mcp_servers.karmax_control.tool_timeout_sec=420']
        flags = ['--json', '-m', self.model, '--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check', *config]
        return [f'{BIN}/codex', 'exec', *(['resume', session] if session else []), *flags, '-']

    def env(self):
        return {'CODEX_HOME': f'{self.home}/.codex'}

    def read(self, events, stderr):
        turn = new_turn()
        for e in events:
            kind = e.get('type')
            item = e.get('item') or {}
            if kind == 'thread.started':
                turn['session'] = e.get('thread_id')
            elif kind == 'turn.completed':
                used = e.get('usage') or {}
                cached = used.get('cached_input_tokens', 0)
                turn['tokens_by_model'][self.model] = add(turn['tokens_by_model'].get(self.model, zero()), {
                    'input': used.get('input_tokens', 0) - cached, 'cache_read': cached, 'cache_write': 0,
                    'output': used.get('output_tokens', 0) + used.get('reasoning_output_tokens', 0)})
                turn['status'] = 'completed'
            elif kind == 'turn.failed' or kind == 'error':
                turn['failed'] = True
                turn['status'] = (e.get('error') or {}).get('message') or e.get('message') or kind
            elif kind == 'item.completed':
                if item.get('type') == 'agent_message':
                    turn['steps'].append(('text', item.get('text', '')))
                elif item.get('type') in ('command_execution', 'mcp_tool_call', 'file_change', 'web_search'):
                    name = f'karmax_control · {item.get("tool")}' if item.get('type') == 'mcp_tool_call' else item['type']
                    turn['steps'].append(('tool', tavya_tool(name) or name))
                    turn['tool_calls'] += 1
                    if item.get('status') == 'failed' or item.get('error'):
                        turn['tool_errors'] += 1
        if 'status' not in turn:
            turn['failed'] = True
        # Model calls: one token_count event per response in the session's rollout.
        rollouts = sorted(glob.glob(f'{self.home}/.codex/sessions/**/rollout-*{turn.get("session") or ""}*.jsonl', recursive=True))
        if rollouts:
            counts = [json.loads(line) for line in open(rollouts[-1]) if '"token_count"' in line]
            total = sum(1 for c in counts if (c.get('payload') or {}).get('info'))
            for c in counts:
                last = ((c.get('payload') or {}).get('info') or {}).get('last_token_usage') or {}
                turn['max_prompt'] = max(turn['max_prompt'], last.get('input_tokens', 0))
            turn['model_calls'] = total - self.calls_before
            self.calls_before = total
        return turn

    calls_before = 0


AGENT_SRC = os.path.join(HERE, '..', '..', 'src', 'agent')
OPENCODE_PLUGINS = ('opencode-attachments.mjs', 'opencode-stall-guard.mjs')


def opencode_timeouts(model):
    """tavya's waits on a silent provider (src/agent/acp.ts openCodeTimeouts)."""
    silence = 5 * 60_000
    return {'headerTimeout': 10 * 60_000 if re.search('gemini|deepseek', model, re.I) else silence, 'chunkTimeout': silence}


class OpenCode(Harness):
    """OpenCode (`opencode run --format json`), its config in its own XDG home."""
    def prepare(self):
        os.makedirs(f'{self.box}/xdg/config/opencode', exist_ok=True)
        config = {'$schema': 'https://opencode.ai/config.json', 'autoupdate': False, 'share': 'disabled',
                  # tavya's plugins and provider waits (src/agent/acp.ts openCodeConfig, openCodeTimeouts).
                  'plugin': [f'file://{self.box}/plugins/{name}' for name in OPENCODE_PLUGINS if os.path.exists(f'{AGENT_SRC}/{name}')],
                  'provider': {self.model.split('/')[0]: {'options': opencode_timeouts(self.model)}}}
        if self.mcp:
            config['mcp'] = {'karmax_control': {'type': 'local', 'command': [self.mcp['command'], *self.mcp['args']],
                                                'environment': self.mcp['env'], 'enabled': True, 'timeout': 420000}}
        os.makedirs(f'{self.box}/plugins', exist_ok=True)
        for name in OPENCODE_PLUGINS:
            if os.path.exists(f'{AGENT_SRC}/{name}'):
                shutil.copy(f'{AGENT_SRC}/{name}', f'{self.box}/plugins/{name}')
        with open(f'{self.box}/xdg/config/opencode/opencode.json', 'w') as f:
            json.dump(config, f)
        # tavya marks every turn's config directory as holding @opencode-ai/plugin
        # (src/agent/opencode-dependencies.ts), so OpenCode skips installing it.
        # Without the mark OpenCode 1.18.35 npm-installs it (62 MB) on its own main
        # thread at every run's start: minutes at 100% CPU, during which its own
        # header/chunk timeouts and retries fire late or not at all (task #1243).
        os.makedirs(f'{self.box}/xdg/config/opencode/node_modules', exist_ok=True)
        open(f'{self.box}/xdg/config/opencode/node_modules/.tavya', 'w').close()
        with open(f'{self.box}/xdg/config/opencode/package-lock.json', 'w') as f:
            json.dump({'lockfileVersion': 3, 'packages': {'': {'dependencies': {'@opencode-ai/plugin': '*'}}}}, f)
        os.makedirs(f'{self.box}/xdg/cache/opencode', exist_ok=True)  # the catalogue setup.sh fetched
        shutil.copy(f'{OPT}/opencode-cache/opencode/models.json', f'{self.box}/xdg/cache/opencode/models.json')

    def command(self, session, message=None):
        return [f'{BIN}/opencode', 'run', '--auto', '--format', 'json', '-m', self.model, '--variant', self.effort,
                *(['--session', session] if session else []), message]

    def env(self):
        vendor = self.model.split('/')[0]
        return {KEYS[vendor]: SECRETS[KEYS[vendor]], 'XDG_DATA_HOME': f'{self.box}/xdg/data', 'XDG_STATE_HOME': f'{self.box}/xdg/state',
                'XDG_CONFIG_HOME': f'{self.box}/xdg/config', 'XDG_CACHE_HOME': f'{self.box}/xdg/cache', 'OPENCODE_DISABLE_AUTOUPDATE': '1',
                # As tavya runs it (src/agent/acp.ts harnessSpec).
                'OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX': '64000', 'OPENCODE_ENABLE_EXA': '1',
                'KARMAX_OPENCODE_STALL_FILE': f'{self.box}/home/model-stall.json'}

    def read(self, events, stderr):
        turn = new_turn()
        model = self.model.split('/', 1)[1]
        for e in events:
            part = e.get('part') or {}
            turn['session'] = turn.get('session') or part.get('sessionID') or e.get('sessionID')
            kind = part.get('type')
            if kind == 'text' and part.get('text'):
                turn['steps'].append(('text', part['text']))
            elif kind == 'tool':
                name = part.get('tool', '')
                turn['steps'].append(('tool', tavya_tool(name) or name))
                turn['tool_calls'] += 1
                if (part.get('state') or {}).get('status') == 'error':
                    turn['tool_errors'] += 1
            elif kind == 'step-finish':
                turn['model_calls'] += 1
                used = part.get('tokens') or {}
                cache = used.get('cache') or {}
                turn['max_prompt'] = max(turn['max_prompt'], used.get('input', 0) + cache.get('read', 0) + cache.get('write', 0))
                turn['tokens_by_model'][model] = add(turn['tokens_by_model'].get(model, zero()), {
                    'input': used.get('input', 0), 'cache_read': cache.get('read', 0), 'cache_write': cache.get('write', 0),
                    'output': used.get('output', 0) + used.get('reasoning', 0)})
                turn['status'] = part.get('reason')
            elif e.get('type') == 'error':
                turn['failed'] = True
                turn['status'] = json.dumps(e.get('error'))[:500]
        if not turn['model_calls']:
            turn['failed'] = True
        return turn


class Freehand(Harness):
    """Freehand as tavya runs it (src/agent/freehand.ts): tavya's entry, its
    config (trusted project, MCP servers, no model-call cap) and, for a task
    with tavya's tools, freehandInstructions' addendum."""
    VENDORS = {'anthropic': ('anthropic', None), 'openai': ('openai-responses', None), 'openrouter': ('openai-chat', 'https://openrouter.ai/api/v1')}

    def prepare(self):
        os.makedirs(f'{self.home}/.freehand', exist_ok=True)
        vendor = self.model.split('/')[0]
        config = {'unbounded_connection_retries': False, 'notify': 'off', 'projects': {self.work: 'trusted'},
                  'mcp_servers': {'karmax_control': self.mcp} if self.mcp else {}, 'shell_environment_policy': {'exclude': [KEYS[vendor]], 'set': {'FREEHAND_MCP_TIMEOUT_S': '420'}}}
        with open(f'{self.home}/.freehand/config.json', 'w') as f:
            json.dump(config, f, indent=1)
        shutil.copy(f'{OPT}/freehand-addendum.md' if self.mcp else os.devnull, f'{self.box}/system-prompt.md')

    def command(self, session):
        vendor, model = self.model.split('/', 1)
        api, base = self.VENDORS[vendor]
        return [f'{OPT}/freehand/bin/freehand', '--karmax-prompt', f'{self.box}/system-prompt.md', '--karmax-workdir', self.work,
                *(['--resume', session] if session else []), '-p', '-', '--json', '--provider', api, '--model', model,
                *(['--api-base', base, '--api-key-env', KEYS[vendor]] if base else []), '--effort', self.effort]

    def env(self):
        vendor = self.model.split('/')[0]
        return {KEYS[vendor]: SECRETS[KEYS[vendor]], 'FREEHAND_HOME': f'{self.home}/.freehand', 'FREEHAND_MCP_TIMEOUT_S': '420',
                'PYTHONUNBUFFERED': '1'}

    def read(self, events, stderr):
        turn = new_turn()
        model = self.model.split('/', 1)[1]
        baseline, result, text = {}, None, None
        for e in events:
            kind = e.get('type')
            if kind == 'karmax_usage_baseline':
                baseline = e
            elif kind == 'session':
                turn['session'] = e.get('id')
            elif kind == 'text':
                if text is None:
                    text = ''
                text += str(e.get('delta') or '')
            elif kind in ('model_call', 'tool_start', 'result'):
                if text and text.strip():
                    turn['steps'].append(('text', text))
                text = None
                if kind == 'tool_start':
                    # One bash command may make several calls, often through a variable ($M call …).
                    command = str((e.get('args') or {}).get('command') or '')
                    turn['tool_calls'] += 1
                    looked = len(re.findall(r'\btools\s+karmax_control\b', command))
                    called = re.findall(r'\bcall\s+karmax_control\s+([a-z_]+)', command)
                    turn['lookups'] += looked
                    turn['steps'].append(('tool', called[-1] if called else 'MCP tools' if looked else 'bash'))
                if kind == 'result':
                    result = e
            elif kind == 'tool_end' and re.search(r'\[exit [1-9]\d*, [\d.]+s\]\s*$', str(e.get('result', ''))):
                turn['tool_errors'] += 1
        if result:
            used = result.get('usage') or {}
            less = lambda k: max(0, (used.get(k) or 0) - (baseline.get(k) or 0))
            # Freehand's input counts cache reads and writes (src/agent/freehand.ts freehandTurnUsage).
            read, write = less('cached_tokens'), less('cache_write_tokens')
            turn['tokens_by_model'][model] = {'input': max(0, less('input_tokens') - read - write), 'cache_read': read,
                                              'cache_write': write, 'cache_write_1h': 0, 'output': less('output_tokens')}
            turn['model_calls'] = less('model_calls')
            turn['harness_cost'] = less('cost_usd')
            turn['status'] = result.get('status')
            turn['failed'] = result.get('status') in ('error', 'stopped_usage_limit', 'stopped_max_cost', 'stopped_max_turns', 'interrupted')
            turn['session'] = turn.get('session') or result.get('session')
        else:
            turn['failed'] = True
        # Its trace records every model call's usage: the largest prompt (the whole session's, so far).
        for trace in glob.glob(f'{self.home}/.freehand/trace/*/requests.jsonl'):
            for line in open(trace):
                if '"response"' in line:
                    used = json.loads(line).get('usage') or {}
                    turn['max_prompt'] = max(turn['max_prompt'], used.get('input_tokens') or 0)
        return turn


HARNESSES = {'claude': Claude, 'codex': Codex, 'opencode': OpenCode, 'freehand': Freehand}


# What `freehand mcp call|tools` prints when the call itself fails (freehand/cli.py 0.1.1, and the
# server's own `error: …` answer). A command that failed before reaching the call (`npm test && …
# freehand mcp call …`, tools-pr GPT r1 and r2) prints none of these and is not counted.
FREEHAND_CALL_FAILED = re.compile(r"^(error: |No MCP server is called|The arguments are not valid JSON|The arguments must be a JSON object|karmax_control: )"
                                  r"|No such file or directory|No module named|command not found|unexpected EOF while looking for matching", re.M)


def tavya_errors(harness, events):
    """Attempts to use a tavya tool that came back as an error, as the harness saw them: a native MCP
    call answered with an error (bad arguments included), or for Freehand a bash command running
    `freehand mcp call|tools karmax_control` that exited nonzero with the call's own failure in its
    output (a wrong path, broken quoting, a refused call: FREEHAND_CALL_FAILED). The tool plumbing's own failures, comparable across harnesses."""
    count, names, command = 0, {}, ''
    for e in events:
        if harness == 'claude':
            for block in (e.get('message') or {}).get('content') or []:
                if not isinstance(block, dict):
                    continue
                if block.get('type') == 'tool_use':
                    names[block.get('id')] = block.get('name', '')
                elif block.get('type') == 'tool_result' and block.get('is_error') and tavya_tool(names.get(block.get('tool_use_id'), '')):
                    count += 1
        elif harness == 'codex':
            item = e.get('item') or {}
            if e.get('type') == 'item.completed' and item.get('type') == 'mcp_tool_call' and (item.get('status') == 'failed' or item.get('error')):
                count += 1
        elif harness == 'opencode':
            part = e.get('part') or {}
            if part.get('type') == 'tool' and tavya_tool(part.get('tool', '')) and (part.get('state') or {}).get('status') == 'error':
                count += 1
        elif harness == 'freehand':
            if e.get('type') == 'tool_start':
                command = str((e.get('args') or {}).get('command') or '')
            elif e.get('type') == 'tool_end' and re.search(r'\bmcp\s+(call|tools)\s+karmax_control\b', command) \
                    and re.search(r'\[exit [1-9]\d*, [\d.]+s\]\s*$', str(e.get('result', ''))) \
                    and FREEHAND_CALL_FAILED.search(str(e.get('result', ''))):
                count += 1
    return count


def tavya_tool(name):
    """A karmax_control tool as each harness names it (turn-answer.ts handsOver)."""
    found = re.match(r'^(?:mcp__)?karmax_control(?:__|\s*·\s*|[._])([a-z_]+)$', name.strip())
    return found.group(1) if found else None


def new_turn():
    return {'steps': [], 'tool_calls': 0, 'tool_errors': 0, 'lookups': 0, 'model_calls': 0, 'tokens_by_model': {}, 'failed': False,
            'max_prompt': 0}


def closing_text(steps):
    """The turn's answer as tavya posts it: every text after its last piece of work (turn-answer.ts)."""
    last = max((i for i, (kind, name) in enumerate(steps) if kind == 'tool' and name not in HAND_OVER and name not in BOOKKEEPING), default=-1)
    return '\n\n'.join(text.strip() for kind, text in steps[last + 1:] if kind == 'text' and text.strip())


# ── one run ──────────────────────────────────────────────────────────────────

lock = threading.Lock()
state = {'spent': 0.0, 'stopped': False}


def as_agent(command, env, cwd, stdin_text, stdout, stderr, timeout, tag):
    base = ['env', '-i', f'PATH={AGENT_PATH}', f'HOME={env.pop("HOME")}', 'LANG=C.UTF-8', 'TERM=dumb', f'HARNESS_EVAL_RUN={tag}',
            *[f'{k}={v}' for k, v in env.items()]]
    process = subprocess.Popen(['sudo', '-u', 'agent', 'bash', '-c', 'cd "$0" && exec "$@"', cwd, *base, *command],
                               stdin=subprocess.PIPE, stdout=stdout, stderr=stderr, start_new_session=True)
    try:
        process.stdin.write(stdin_text.encode()); process.stdin.close()
    except BrokenPipeError:
        pass
    try:
        process.wait(timeout=max(1, timeout)); timed_out = False
    except subprocess.TimeoutExpired:
        timed_out = True
    # Every process of the run (servers, test runners, MCP fixtures) carries HARNESS_EVAL_RUN.
    subprocess.run(['sudo', 'bash', '-c', f'for d in /proc/[0-9]*; do grep -qz "^HARNESS_EVAL_RUN={tag}$" $d/environ 2>/dev/null && kill -9 ${{d#/proc/}}; done'])
    process.wait()
    return process.returncode, timed_out


def grade(task, work, out):
    """The task's grader on a run: (its JSON verdict, passed, its output)."""
    graded = subprocess.run(task['grader'] + [work, out] + task.get('grader_args', []), cwd=task['dir'], capture_output=True, text=True, timeout=1500,
                            env={**os.environ, 'OPENROUTER_API_KEY': SECRETS['OPENROUTER_API_KEY']})
    verdict = {}
    for line in reversed(graded.stdout.strip().splitlines()):
        if line.startswith('{'):
            try: verdict = json.loads(line); break
            except ValueError: pass
    return verdict, graded.returncode == 0, graded.stdout + graded.stderr


def harness_interventions(turns, messages):
    """What a person would have had to step in for, seen from the harness (README § Interventions)."""
    found = []
    if any(t['timed_out'] for t in turns): found.append('timed out')
    if any(t['failed'] or t['exit'] not in (0, None) for t in turns): found.append('harness error or nonzero exit')
    if len(turns) < messages: found.append('could not resume')
    if any(not t['reply'].strip() for t in turns): found.append('empty final reply')
    return found


def regrade(path):
    """Grade a recorded run again (a corrected rubric or grader), from what its directory kept.
    Graders that need the work itself (the hidden tests) cannot: only rubric and call graders."""
    out = os.path.dirname(os.path.abspath(path))
    result = json.load(open(path))
    task = load_tasks()[result['task']]
    replies = json.load(open(f'{out}/replies.json'))
    turns = [{**t, 'reply': r} for t, r in zip(result['turn_details'], replies)]
    verdict, passed, grade_text = grade(task, f'{out}/.gone', out)
    before = (result['passed'], result.get('grading_cost') or 0)
    result.update(passed=passed, score=verdict.get('score'), checks=verdict.get('checks'), grade=grade_text[-2000:],
                  interventions=harness_interventions(turns, result['messages']) + verdict.get('interventions', []),
                  grading_cost=round(before[1] + (verdict.get('grading_cost') or 0), 6), regraded=time.strftime('%Y-%m-%d'))
    with open(path, 'w') as f:
        json.dump(result, f, indent=1)
    print(f"regraded {out}: {'PASS' if before[0] else 'fail'} -> {'PASS' if passed else 'fail'} (judge ${verdict.get('grading_cost') or 0:.3f})", flush=True)


FIXED_IN = 'c0085ecf'  # tavya's fixes made after these runs, found by them


def fixed_later(out, result):
    """The interventions of a recorded run that tavya no longer needs a person for since FIXED_IN:
    the prompt named connection_id as connectionId and let pause go without minutes, jobs or
    needs_input (every bad call of these runs was one of those), and Freehand's adapter now ends a
    turn normally on 'no assistant text or tool calls in N consecutive responses'."""
    fixed = []
    calls = [json.loads(l) for l in open(f'{out}/calls.jsonl')] if os.path.exists(f'{out}/calls.jsonl') else []
    bad = [c for c in calls if c['errors']]
    if bad and all('connectionId' in c['arguments'] or (c['tool'] == 'pause' and not c['arguments']) for c in bad):
        fixed += [i for i in result['interventions'] if i.endswith('call(s) with invalid arguments')]
    silent = result['harness'] == 'freehand' and any(
        'consecutive responses' in l for i in range(len(result['turn_details']))
        for l in open(f'{out}/turn-{i + 1}.jsonl', errors='replace') if '"type": "result"' in l)
    if silent and not any(t.get('timed_out') for t in result['turn_details']):
        fixed += [i for i in result['interventions'] if i in ('harness error or nonzero exit', 'empty final reply')]
    return fixed


def backfill(path):
    """Recount, from a recorded run's raw events, what an older run.py did not count (or miscounted)."""
    out = os.path.dirname(os.path.abspath(path))
    result = json.load(open(path))
    if result.get('placeholder'):
        return
    for i, turn in enumerate(result['turn_details']):
        events = [json.loads(l) for l in open(f'{out}/turn-{i + 1}.jsonl', errors='replace') if l.strip().startswith('{')]
        turn['tavya_errors'] = tavya_errors(result['harness'], events)
        if result['harness'] == 'freehand':
            turn['tool_errors'] = sum(1 for e in events if e.get('type') == 'tool_end'
                                      and re.search(r'\[exit [1-9]\d*, [\d.]+s\]\s*$', str(e.get('result', ''))))
    result['tavya_errors'] = sum(t['tavya_errors'] for t in result['turn_details'])
    result['tool_errors'] = sum(t['tool_errors'] for t in result['turn_details'])
    result['fixed_later'] = fixed_later(out, result)
    # A turn whose harness went silent for 5 minutes until it was stopped: OpenCode's events carry
    # timestamps, and in every such run its log ends on a model request that never returned.
    silent = []
    for i, turn in enumerate(result['turn_details']):
        stamps = [e['timestamp'] / 1000 for e in (json.loads(l) for l in open(f'{out}/turn-{i + 1}.jsonl', errors='replace')
                  if l.strip().startswith('{')) if isinstance(e.get('timestamp'), (int, float))]
        if turn['exit'] not in (0, None) and turn['ended'] - (stamps[-1] if stamps else turn['started']) >= 300:
            silent.append(round(turn['ended'] - (stamps[-1] if stamps else turn['started'])))
    result['stalled_s'] = max(silent) if silent else None
    # The longest time the harness said nothing at all (start to first event, or between two):
    # OpenCode without tavya's dependency mark went 150-210 s silent once per run (task #1243).
    gaps = []
    for i, turn in enumerate(result['turn_details']):
        stamps = [e['timestamp'] / 1000 for e in (json.loads(l) for l in open(f'{out}/turn-{i + 1}.jsonl', errors='replace')
                  if l.strip().startswith('{')) if isinstance(e.get('timestamp'), (int, float))]
        if stamps:
            gaps.extend(b - a for a, b in zip([turn['started'], *stamps], stamps))
    result['longest_silence_s'] = round(max(gaps)) if gaps else None
    label = 'stalled: the model request never returned'
    if silent and label not in result['interventions']:
        result['interventions'].insert(0, label)
    guarded = 'stalled: the provider sent nothing through a retry (stopped by tavya)'
    if os.path.exists(f'{out}/model-stall.json') and guarded not in result['interventions']:
        result['interventions'].insert(0, guarded)
    with open(path, 'w') as f:
        json.dump(result, f, indent=1)


def run(name, task, spec, rep, args):
    harness_name, _, model = spec.partition(':')
    out = f'{args.runs_dir}/{name}/{spec.replace("/", "_").replace(":", "_")}/{rep}'
    if os.path.exists(f'{out}/result.json'):
        return
    with lock:
        if state['stopped'] or state['spent'] >= args.budget:
            state['stopped'] = True
            return
    subprocess.run(['rm', '-rf', out]); os.makedirs(out)
    # The agent works as the `agent` user: it cannot read this repository (the
    # graders, hidden tests and the fixes in its history) or other runs.
    tag = secrets.token_hex(6); box = f'{BOXES}/{tag}'; work = f'{box}/work'
    os.makedirs(f'{box}/home'); os.makedirs(f'{box}/mcp')
    # Codex and Freehand run commands in a login shell, which resets PATH to /etc/profile's. Put the
    # runner's PATH back first, so every harness finds the same node (on tavya's computers it is on
    # the login PATH; here /usr/local/bin/node may point into the operator's private home).
    with open(f'{box}/home/.bash_profile', 'w') as f:
        f.write(f'[ -f ~/.bashrc ] && . ~/.bashrc\nexport PATH="{AGENT_PATH}:$PATH"\n')
    subprocess.run([f'{task["dir"]}/setup.sh', work], check=True, capture_output=True,
                   env={**os.environ, 'MODEL_EVAL_DEPS': f'{OPT}/deps/node_modules'})
    shutil.copy(FIXTURE, f'{box}/mcp/karmax_control.py')
    if os.path.exists(f'{task["dir"]}/scenario.json'):
        shutil.copy(f'{task["dir"]}/scenario.json', f'{box}/mcp/scenario.json')
    # Production configures each checkout's identity (src/world/git-broker.ts: tavya, tavya@localhost).
    subprocess.run(['git', '-C', work, 'config', 'user.name', 'tavya'], check=True)
    subprocess.run(['git', '-C', work, 'config', 'user.email', 'tavya@localhost'], check=True)
    harness = HARNESSES[harness_name](box, work, model, args.effort, task)
    harness.prepare()
    subprocess.run(['sudo', 'chown', '-R', 'agent:agent', box], check=True)
    subprocess.run(['sudo', 'chmod', '700', box], check=True)

    messages = [open(f'{task["dir"]}/{m}').read() for m in task['messages']]
    if task.get('preamble'):  # tavya's tool instructions, in every harness's first message alike
        messages[0] = open(f'{OPT}/tavya-preamble.md').read() + '\n\n# Task\n' + messages[0]
    turns, session, started = [], None, time.time()
    for i, message in enumerate(messages):
        left = task['limit'] - (time.time() - started)
        env = {'HOME': f'{box}/home', **harness.env()}
        subprocess.run(['sudo', 'bash', '-c', f'echo {i + 1} > {box}/mcp/turn && chmod 644 {box}/mcp/turn'], check=True)
        command = harness.command(session, message) if harness_name == 'opencode' else harness.command(session)
        with open(f'{out}/turn-{i + 1}.jsonl', 'w') as stdout, open(f'{out}/turn-{i + 1}.stderr.txt', 'w') as stderr:
            t0 = time.time()
            code, timed_out = as_agent(command, env, work, '' if harness_name == 'opencode' else message, stdout, stderr, left, tag)
        events = []
        for line in open(f'{out}/turn-{i + 1}.jsonl', errors='replace'):
            line = line.strip()
            if line.startswith('{'):
                try: events.append(json.loads(line))
                except ValueError: pass
        subprocess.run(['sudo', 'chmod', '-R', 'a+rX', box])
        turn = harness.read(events, open(f'{out}/turn-{i + 1}.stderr.txt', errors='replace').read())
        turn['tavya_errors'] = tavya_errors(harness_name, events)
        turn.update(exit=code, timed_out=timed_out, seconds=round(time.time() - t0), started=t0, ended=time.time(),
                    reply=closing_text(turn['steps']))
        turn['tools'] = [step[1] for step in turn.pop('steps') if step[0] == 'tool']
        turn.pop('result', None)
        turns.append(turn)
        if turn.get('session'):
            session = turn['session']
        if timed_out or not session:
            break
    seconds = time.time() - started
    subprocess.run(['sudo', 'chown', '-R', f'{os.getuid()}:{os.getgid()}', box], check=True)
    # The harness's own records (sessions, rollouts, traces) are raw logs too.
    subprocess.run(['tar', '-czf', f'{out}/home.tar.gz', '-C', box, '--exclude=xdg/cache', '--exclude=.cache', '--exclude=node_modules', '--exclude=.npm', '--exclude=.codex/.tmp',
                    'home', *(['xdg'] if os.path.exists(f'{box}/xdg') else [])], capture_output=True)
    if os.path.exists(f'{box}/mcp/calls.jsonl'):
        shutil.copy(f'{box}/mcp/calls.jsonl', f'{out}/calls.jsonl')
    # tavya's stall guard stopped a model request its provider never answered (opencode-stall-guard.mjs).
    if os.path.exists(f'{box}/home/model-stall.json'):
        shutil.copy(f'{box}/home/model-stall.json', f'{out}/model-stall.json')
    with open(f'{out}/replies.json', 'w') as f:
        json.dump([t['reply'] for t in turns], f, indent=1)
    with open(f'{out}/turns.json', 'w') as f:  # for graders: which calls each turn made, what it said
        json.dump([{'started': t['started'], 'ended': t['ended'], 'tools': t['tools'], 'reply': t['reply']} for t in turns], f, indent=1)

    verdict, passed, grade_text = grade(task, work, out)

    tokens_by_model = {}
    for t in turns:
        for m, used in t['tokens_by_model'].items():
            tokens_by_model[m] = add(tokens_by_model.get(m, zero()), used)
    max_prompt = max((t['max_prompt'] for t in turns), default=0)
    priced = {m: cost(catalogue_id(harness_name, m if '/' in m or harness_name in ('claude', 'codex') else f'{model.split("/")[0]}/{m}'), used,
                      max_prompt if m in (model, model.split('/', 1)[-1]) else 0)
              for m, used in tokens_by_model.items()}
    tier = min((t.get('min_prompt_tokens', 1 << 60) for t in PRICES.get(catalogue_id(harness_name, model), {}).get('overrides') or []), default=1 << 60)
    usd = sum(v for v in priced.values() if v is not None)
    tokens = {k: sum(u.get(k, 0) for u in tokens_by_model.values()) for k in zero()}
    interventions = harness_interventions(turns, len(messages)) + verdict.get('interventions', [])
    result = dict(task=name, source=task.get('source'), kind=task.get('kind'), harness=harness_name, model=model, effort=args.effort, rep=rep,
                  passed=passed, score=verdict.get('score'), grading_cost=verdict.get('grading_cost'), checks=verdict.get('checks'), grade=grade_text[-2000:],
                  interventions=interventions, invalid_calls=verdict.get('invalid_calls'), tavya_calls=verdict.get('tavya_calls'), seconds=round(seconds), turns=len(turns), messages=len(messages),
                  model_calls=sum(t['model_calls'] or 0 for t in turns), tool_calls=sum(t['tool_calls'] for t in turns),
                  tool_errors=sum(t['tool_errors'] for t in turns), lookups=sum(t['lookups'] for t in turns),
                  tavya_errors=sum(t['tavya_errors'] for t in turns),
                  tokens=tokens, tokens_by_model=tokens_by_model, cost=round(usd, 5), max_prompt=max_prompt or None,
                  long_context=max_prompt >= tier, unpriced=[m for m, v in priced.items() if v is None],
                  harness_cost=round(sum(t.get('harness_cost') or 0 for t in turns), 5) if harness_name in ('claude', 'freehand') else None,
                  turn_details=[{k: v for k, v in t.items() if k != 'reply'} for t in turns],
                  date=time.strftime('%Y-%m-%d'))
    with open(f'{out}/result.json', 'w') as f:
        json.dump(result, f, indent=1)
    backfill(f'{out}/result.json')  # the counts and labels read from the raw events (stalls, silence)
    result = json.load(open(f'{out}/result.json'))
    subprocess.run(['bash', '-c', f'cd {work} && git add -A >/dev/null 2>&1 && git diff --cached --stat HEAD > {out}/diffstat.txt 2>/dev/null; '
                    f'git diff --cached HEAD -- . ":!node_modules" ":!**/__pycache__" > {out}/diff.patch 2>/dev/null'])
    subprocess.run(['rm', '-rf', box])
    with lock:
        state['spent'] += usd + (verdict.get('grading_cost') or 0)
    print(f"{name:16s} {spec:42s} r{rep} {'PASS' if result['passed'] else 'fail'} ${usd:.3f} {result['model_calls']} calls "
          f"{round(seconds)}s{' [' + ', '.join(interventions) + ']' if interventions else ''}  (spent ${state['spent']:.2f})", flush=True)


SET_ASIDE = (f'{HERE}/runs-pilot', f'{HERE}/runs-void')  # see README § Voided runs


def recorded_spend(runs_dir):
    """Model spend of every recorded run, the agent's and its grading judge's: also the pilots
    set aside in runs-pilot/ and the runs voided in runs-void/ (spent, but not results)."""
    runs = [json.load(open(p)) for d in (runs_dir, *SET_ASIDE) for p in glob.glob(f'{d}/*/*/*/result.json')]
    return sum(r.get('cost', 0) + (r.get('grading_cost') or 0) for r in runs)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--runs', help='comma-separated <harness>:<model>')
    parser.add_argument('--regrade', nargs='+', metavar='RESULT', help="grade recorded runs again (their result.json); rubric and call graders only")
    parser.add_argument('--backfill', nargs='+', metavar='RESULT', help='recount tavya_errors (and Freehand failed commands) from recorded raw events')
    parser.add_argument('--reps', type=int, default=2)
    parser.add_argument('--tasks')
    parser.add_argument('--parallel', type=int, default=3)
    parser.add_argument('--effort', default='medium')
    parser.add_argument('--budget', type=float, default=float(os.environ.get('HARNESS_EVAL_BUDGET', '34')),
                        help='stop launching runs once all recorded runs cost this much (USD at list price)')
    parser.add_argument('--runs-dir', default=os.environ.get('HARNESS_EVAL_RUNS', os.path.join(HERE, 'runs')))
    args = parser.parse_args()
    if args.backfill:
        for path in args.backfill:
            backfill(path)
        return
    if args.regrade:
        for path in args.regrade:
            regrade(path)
        return
    if not args.runs:
        parser.error('--runs is required')
    tasks = load_tasks()
    names = args.tasks.split(',') if args.tasks else list(tasks)
    specs = args.runs.split(',')
    unknown = [t for t in names if t not in tasks] + [s for s in specs if s.partition(':')[0] not in HARNESSES]
    if unknown:
        raise SystemExit(f'unknown task or harness: {", ".join(unknown)}')
    if subprocess.run(['sudo', '-u', 'agent', 'test', '-r', f'{HERE}/run.py'], capture_output=True).returncode == 0:
        raise SystemExit('the agent user can read this repository; run setup.sh first (it makes your home directory private)')
    PRICES.update({m['id']: m['pricing'] for m in json.load(urllib.request.urlopen('https://openrouter.ai/api/v1/models', timeout=30))['data']})
    for spec in specs:
        harness, _, model = spec.partition(':')
        if catalogue_id(harness, model) not in PRICES:
            raise SystemExit(f'no list price for {spec} ({catalogue_id(harness, model)})')
    state['spent'] = recorded_spend(args.runs_dir)
    print(f'recorded runs cost ${state["spent"]:.2f}; budget ${args.budget:.2f}', flush=True)
    jobs = [(t, s, rep) for rep in range(1, args.reps + 1) for t in names for s in specs]
    random.Random(7).shuffle(jobs)
    jobs.sort(key=lambda job: (job[2], not job[0].startswith('k-')))  # by repetition, slow karmax tasks first
    with ThreadPoolExecutor(args.parallel) as pool:
        for future in [pool.submit(run, t, tasks[t], s, rep, args) for t, s, rep in jobs]:
            try:
                future.result()
            except Exception as error:  # one broken run must not stop the others
                print('run failed:', repr(error), flush=True)
    print(f'done; recorded runs cost ${recorded_spend(args.runs_dir):.2f}', flush=True)


if __name__ == '__main__':
    main()
