import { describe, it, expect } from 'vitest';
import {
  ProviderFailure,
  isProviderPolicyRejection,
  classifyProviderTurnError,
  classifyLimitError,
  isUnsendableSession,
  freshSessionNotice,
  isTransportError,
  isResourceKill,
  agentStopSignal,
  nativeProviderDiagnostic,
  providerFailureDisplay,
  providerErrorFromMessage,
  providerFailure,
  resetAtFromHint,
  ProviderStreamError,
  SandboxProviderFailure,
  confirmSandboxFailure,
  cappedModelWindow,
  modelWindowServes,
  isNetworkEdgeBlock,
  ProviderOutage,
  modelProviderUnavailable,
  ModelRequestStalled,
  NetworkEdgeBlock,
  loginRefusalNotice,
} from '../src/agent/limits.js';
import { jitteredWait, providerOutageGiveUp, PROVIDER_WAIT_MS } from '../src/workflows/failures.js';
import type { UsageSnapshot } from '../src/agent/usage.js';

describe('classifyLimitError', () => {
  it.each([
    'organization model request rate limit exceeded',
    'organization remote sandbox start rate limit exceeded',
    'organization active model turn limit reached',
    'E2B RateLimitError 429', 'npm registry HTTP 401 unauthorized', 'Disk quota exceeded',
  ])('never parks a login for an untagged error: %s', (message) => {
    expect(classifyProviderTurnError(new Error(message), 'claude').classification.limited).toBe(false);
  });

  it('does not turn unrelated build output into a provider safety rejection', () => {
    expect(isProviderPolicyRejection(new Error('tests/content_policy_violation.test.ts failed'))).toBe(false);
    expect(isProviderPolicyRejection(new Error('fixture says blocked by our safety systems'))).toBe(false);
    expect(isProviderPolicyRejection({ error: { code: 'content_policy_violation' } })).toBe(true);
    expect(isProviderPolicyRejection({ code: 'test_content_policy_violation_fixture' })).toBe(false);
  });
  it('recognizes every Codex request-level safety code (cyberPolicy, bioPolicy since 0.171.0)', () => {
    for (const code of ['cyberPolicy', 'bioPolicy', 'misalignmentPolicyViolation'])
      expect(isProviderPolicyRejection({ error: { message: 'flagged', codexErrorInfo: code } })).toBe(true);
    expect(isProviderPolicyRejection(new Error('This request has been flagged for possible cybersecurity risk.'), { providerOrigin: true })).toBe(true);
    expect(isProviderPolicyRejection(new Error('This content was flagged for possible biological risk.'), { providerOrigin: true })).toBe(true);
    // Only at the provider boundary: a build log may say the same words.
    expect(isProviderPolicyRejection(new Error('This content was flagged for possible biological risk.'))).toBe(false);
    expect(isProviderPolicyRejection({ code: 'cyberPolicyFixture' })).toBe(false);
  });
  it('keeps safety blocks task-local even when the envelope says unauthorized', () => {
    const message = 'misalignmentPolicyViolation HTTP 401 unauthorized: This request was blocked by our safety systems. Reason: Potentially unintended activity.';
    expect(classifyLimitError(message, { providerOrigin: true })).toEqual({ limited: false });
    expect(classifyProviderTurnError(new Error(message), 'codex').classification.limited).toBe(false);
    expect(isTransportError(message + ' request 503')).toBe(false);
  });

  it('classifies a Claude session-limit string + extracts the reset hint', () => {
    const c = classifyLimitError("You've hit your session limit · resets 3:45pm");
    expect(c.limited).toBe(true);
    expect(c.window).toBe('5h');
    expect(c.resetHint).toBe('3:45pm');
  });

  it('classifies the 5-hour limit by the name Claude Code 2.1.312+ gives it', () => {
    const c = classifyLimitError("You've hit your 5-hour limit · resets 3:45pm");
    expect(c).toMatchObject({ limited: true, window: '5h', resetHint: '3:45pm' });
  });

  it('classifies a weekly-limit string', () => {
    const c = classifyLimitError("You've hit your weekly limit · resets Mon 12:00am");
    expect(c.limited).toBe(true);
    expect(c.window).toBe('weekly');
    expect(c.resetHint?.toLowerCase()).toContain('mon');
  });

  it('captures a Codex machine-readable resets-in-seconds hint', () => {
    const c = classifyLimitError('Codex usage limit reached · resets in 1800s');
    expect(c.limited).toBe(true);
    expect(c.resetHint).toContain('1800');
  });

  it('classifies a model-specific (Opus) limit', () => {
    const c = classifyLimitError("You've hit your Opus limit · resets 3:45pm");
    expect(c.limited).toBe(true);
    expect(c.window).toBe('model');
    expect(c.note).toBe('opus');
  });

  it('treats a raw 429 / rate-limit as limited (default 5h)', () => {
    expect(classifyLimitError('Anthropic API 429: too many requests').limited).toBe(true);
    expect(classifyLimitError('OpenAI Responses API 429: rate limit exceeded').window).toBe('5h');
  });

  it('flags a HARD billing/quota-exhaustion error (needs a human, not a refresh)', () => {
    const c = classifyLimitError('OpenAI Responses API 429: {"error":{"type":"insufficient_quota","message":"You exceeded your current quota, check your plan and billing"}}');
    expect(c.limited).toBe(true);
    expect(c.hard).toBe(true);
  });

  // Codex 0.172.0 (#62329) names a customer-set API spend limit by scope, in its
  // CodexErrorInfo and its message; OpenAI's raw codes are the snake_case ones.
  it.each([
    '{"error":{"message":"Your API key has reached its spend limit.","codexErrorInfo":"apiKeySpendLimitExceeded"},"willRetry":false}',
    '{"message":"Your API project has reached its spend limit.","codexErrorInfo":"projectSpendLimitExceeded"}',
    'Your API organization has reached its spend limit. (organizationSpendLimitExceeded)',
    'OpenAI Responses API 429: {"error":{"type":"insufficient_quota","code":"organization_spend_limit_exceeded"}}',
    // Codex 0.180.0 (#66999): a model gateway's spend limit (HTTP 429,
    // usage_limit_reached / spend_limit_reached). Its message is the gateway's
    // own, or Codex's default; the code is what is stable.
    '{"error":{"message":"You\'ve reached your spend limit. Contact your administrator for more access.","codexErrorInfo":"gatewaySpendLimitExceeded"},"willRetry":false}',
    '{"error":{"message":"Ask in #ai-access.","codexErrorInfo":"gatewaySpendLimitExceeded"},"willRetry":false}',
    'Ask in #ai-access. (gatewaySpendLimitExceeded)',
  ])('flags a Codex/OpenAI API spend limit as a HARD quota: %s', (message) => {
    expect(classifyLimitError(message, { providerOrigin: true })).toMatchObject({ limited: true, hard: true, kind: 'quota' });
    expect(classifyLimitError(message)).toMatchObject({ limited: true, hard: true, kind: 'quota' });
  });

  it('flags Claude Code usage-credit exhaustion as a HARD limit (task #151)', () => {
    const c = classifyLimitError(
      "Claude Code returned an error result: You're out of usage credits. Run /usage-credits to keep using Fable 5 or /model to switch models.",
    );
    expect(c.limited).toBe(true);
    expect(c.hard).toBe(true);
  });

  it('classifies Anthropic low credit balance as hard billing exhaustion', () => {
    expect(classifyLimitError('Your credit balance is too low to access the Anthropic API.', { providerOrigin: true }))
      .toMatchObject({ limited: true, hard: true, kind: 'quota' });
  });

  it('generalizes novel provider wording by nearby state+noun phrase families', () => {
    const hard = classifyLimitError('Your prepaid balance has now been fully consumed.', { providerOrigin: true });
    expect(hard).toMatchObject({ limited: true, hard: true, kind: 'quota' });

    const transient = classifyLimitError('Your monthly allowance is exhausted; resets tomorrow.', { providerOrigin: true });
    expect(transient).toMatchObject({ limited: true, kind: 'quota' });
    expect(transient.hard).toBeFalsy();
  });

  it('keeps semantic matching scoped to provider-originated failures', () => {
    expect(classifyLimitError('tests failed: expected the credit balance depleted banner')).toEqual({ limited: false });
    expect(classifyLimitError('git hook quota calculation failed')).toEqual({ limited: false });
  });

  it('preserves typed provider metadata and distinguishes structured signals from prose', () => {
    const inferred = providerErrorFromMessage('claude', 'No credits remaining for this account.');
    expect(inferred).toBeInstanceOf(ProviderFailure);
    expect((inferred as ProviderFailure).metadata).toMatchObject({
      kind: 'quota', permanence: 'hard', provider: 'claude', source: 'message',
    });

    const structured = providerFailure('provider event: UsageLimitReached', {
      kind: 'quota', permanence: 'transient', provider: 'codex', resetHint: 'in 90s',
    });
    expect(structured.metadata).toMatchObject({
      kind: 'quota', permanence: 'transient', provider: 'codex', source: 'structured', resetHint: 'in 90s',
    });
  });

  it('retains only safe, actionable native provider diagnostics', () => {
    const diagnostic = nativeProviderDiagnostic({
      error: {
        message: 'The access token expired while starting the model turn.',
        code: 'token_expired',
        status: 401,
        request_id: 'req_01HSAFE',
        authorization: 'Bearer must-never-be-archived',
      },
      access_token: 'must-never-be-archived',
    }, { model: 'gpt-5.6-sol', operation: 'turn/start' });

    expect(diagnostic).toEqual({
      message: 'The access token expired while starting the model turn.',
      code: 'token_expired',
      status: 401,
      requestId: 'req_01HSAFE',
      model: 'gpt-5.6-sol',
      operation: 'turn/start',
    });
    expect(JSON.stringify(diagnostic)).not.toContain('must-never-be-archived');
    expect(nativeProviderDiagnostic('request rejected; authorization: Bearer deeply-secret')).toEqual({
      message: 'request rejected; authorization=[redacted]',
    });
  });

  it('captures current Codex app-server error enum and HTTP field spellings', () => {
    expect(nativeProviderDiagnostic({
      error: {
        message: 'Reconnecting... 2/5',
        codexErrorInfo: 'unauthorized',
        httpStatusCode: 401,
      },
      willRetry: true,
    }, { model: 'gpt-5.6-sol', operation: 'app-server notification' })).toEqual({
      message: 'Reconnecting... 2/5',
      code: 'unauthorized',
      status: 401,
      model: 'gpt-5.6-sol',
      operation: 'app-server notification',
      willRetry: true,
      retryAttempt: 2,
      retryMax: 5,
    });
  });

  it('recovers HTTP metadata embedded only in the current Codex terminal message', () => {
    expect(nativeProviderDiagnostic({
      error: {
        message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses, cf-ray: safe-ray, request id: req_missing_bearer',
        codexErrorInfo: 'other',
      },
      willRetry: false,
    }, { model: 'gpt-5.6-sol', operation: 'turn/completed' })).toEqual({
      message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses, cf-ray: safe-ray, request id: req_missing_bearer',
      code: 'other',
      status: 401,
      requestId: 'req_missing_bearer',
      model: 'gpt-5.6-sol',
      operation: 'turn/completed',
      willRetry: false,
    });
  });

  // Codex's CodexErrorInfo is a tagged enum: unit variants arrive as strings,
  // the rest as { variant: { httpStatusCode } }. String() of that read
  // "[object Object]" in an escalation (tavya-error 04bd4b786b22c16b).
  it('names an object-valued codexErrorInfo by its variant, never [object Object]', () => {
    const diagnostic = nativeProviderDiagnostic({
      message: 'unexpected status 402 Payment Required: This request requires more credits, or fewer max_tokens.',
      codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 402 } },
    }, { model: 'openai/gpt-5.5', operation: 'app-server notification' });
    expect(diagnostic).toMatchObject({ code: 'responseTooManyFailedAttempts', status: 402 });
    expect(nativeProviderDiagnostic({ message: 'x', code: { nested: true, other: 1 } })?.code).toBeUndefined();
  });

  it('renders credential rejection truthfully instead of calling it a usage limit', () => {
    const failure = providerFailure('Codex credential rejected', {
      kind: 'credential', permanence: 'hard', provider: 'codex',
      diagnostic: {
        message: 'The access token expired.', code: 'token_expired', status: 401,
        requestId: 'req_01HSAFE', model: 'gpt-5.6-sol', operation: 'turn/start',
      },
    });

    expect(providerFailureDisplay(failure.metadata)).toBe(
      'Codex credential rejected · token_expired · HTTP 401 · model gpt-5.6-sol · turn/start · request req_01HSAFE: The access token expired.',
    );
    expect(providerFailureDisplay(failure.metadata)).not.toMatch(/usage limit/i);
  });

  it('a plain rate-limit is transient, not hard', () => {
    const c = classifyLimitError('Anthropic API 429: rate limit exceeded, retry after 30s');
    expect(c.limited).toBe(true);
    expect(c.hard).toBeFalsy();
  });

  it('does not flag unrelated errors', () => {
    expect(classifyLimitError('ENOENT: no such file').limited).toBe(false);
    expect(classifyLimitError('git merge conflict in foo.ts').limited).toBe(false);
  });
});

describe('resetAtFromHint', () => {
  const now = Date.UTC(2026, 6, 3, 10, 0, 0); // fixed reference instant

  it('falls back conservatively when the hint is missing', () => {
    expect(resetAtFromHint(undefined, '5h', now)).toBe(now + 5 * 3_600_000);
    expect(resetAtFromHint(undefined, 'weekly', now)).toBe(now + 7 * 24 * 3_600_000);
  });

  it('falls back on an unparseable hint', () => {
    expect(resetAtFromHint('soon-ish', '5h', now)).toBe(now + 5 * 3_600_000);
  });

  it('parses a clock time to a future instant at that local time', () => {
    const at = resetAtFromHint('3:45pm', '5h', now);
    expect(at).toBeGreaterThan(now);
    expect(at).toBeLessThanOrEqual(now + 24 * 3_600_000);
    const d = new Date(at);
    expect(d.getHours()).toBe(15);
    expect(d.getMinutes()).toBe(45);
  });

  it('parses relative "in Ns / N minutes / N hours" hints (Codex resets_in_seconds)', () => {
    expect(resetAtFromHint('in 3600s', '5h', now)).toBe(now + 3600 * 1000);
    expect(resetAtFromHint('in 90 minutes', 'weekly', now)).toBe(now + 90 * 60_000);
    expect(resetAtFromHint('in 3 hours', '5h', now)).toBe(now + 3 * 3_600_000);
  });

  // Task 381 (2026-09-26): Codex said "try again at 5:55 PM" at 05:09, but the
  // hint was dropped and the default 5h window retried twice into the same
  // limit, spending the task's retry budget before the real reset.
  it('reads Codex "try again at <time>" as the reset instant', () => {
    const message = 'You’ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 5:55 PM.';
    const c = classifyLimitError(message, { providerOrigin: true });
    expect(c).toMatchObject({ limited: true, kind: 'quota', resetHint: '5:55 PM' });
    const at = resetAtFromHint(c.resetHint, c.window ?? '5h', now);
    const d = new Date(at);
    expect(at).toBeGreaterThan(now);
    expect([d.getHours(), d.getMinutes()]).toEqual([17, 55]);
    expect(classifyLimitError('Rate limited. Try again in 20 minutes.', { providerOrigin: true }).resetHint)
      .toBe('in 20 minutes');
  });

  it('parses a weekday hint to that upcoming day', () => {
    const at = resetAtFromHint('Mon 12:00am', 'weekly', now);
    expect(at).toBeGreaterThan(now);
    expect(at).toBeLessThanOrEqual(now + 8 * 24 * 3_600_000);
    const d = new Date(at);
    expect(d.getDay()).toBe(1); // Monday
    expect(d.getHours()).toBe(0);
  });
});

describe('isTransportError', () => {
  it.each(['500-iteration loop failed', 'expected 503 rows', 'request id 529'])('does not treat arbitrary numbers as HTTP failures: %s', (message) => {
    expect(isTransportError(message)).toBe(false);
  });

  it('recognizes the suspend/stream failures seen in production', () => {
    expect(isTransportError('Claude Code returned an error result: API Error: Connection closed mid-response. The response above may be incomplete.')).toBe(true);
    expect(isTransportError('fetch failed')).toBe(true);
    expect(isTransportError('read ECONNRESET')).toBe(true);
    expect(isTransportError('connect ECONNREFUSED 127.0.0.1:443')).toBe(true);
    expect(isTransportError('Anthropic API 529: {"error":{"type":"overloaded_error"}}')).toBe(true);
    expect(isTransportError('Anthropic API 503: upstream connect error')).toBe(true);
  });

  it('recognizes provider reconnects, DNS/TLS failures, and temporary host pressure', () => {
    // Exact terminal error from task #225 (the remaining text was provider logs).
    expect(isTransportError('codex app-server turn failed: Reconnecting... 1/5 · failed to refresh available models: timeout waiting for child process to exit')).toBe(true);
    expect(isTransportError('Temporary failure in name resolution')).toBe(true);
    expect(isTransportError('TLS handshake timeout')).toBe(true);
    expect(isTransportError('upstream service unavailable (HTTP 503)')).toBe(true);
    expect(isTransportError('Claude provider server_error: temporarily unavailable')).toBe(true);
    expect(isTransportError('spawn EAGAIN')).toBe(true);
    expect(isTransportError('EMFILE: too many open files')).toBe(true);
  });

  it('recognizes E2B timeout wording and structured transport errors', () => {
    expect(isTransportError('The operation was aborted due to timeout')).toBe(true);
    expect(isTransportError('could not export remote codex state: [canceled] Request handshake timed out after 60000ms')).toBe(true);
    expect(isTransportError(Object.assign(new Error('E2B request failed'), { code: 'ETIMEDOUT' }))).toBe(true);
    expect(isTransportError(Object.assign(new Error('E2B request failed'), { statusCode: 503 }))).toBe(true);
    expect(isTransportError(new Error('E2B request failed', {
      cause: Object.assign(new Error('socket ended'), { code: 'ECONNRESET' }),
    }))).toBe(true);
  });

  it('does NOT swallow agent/semantic errors into the retry path', () => {
    expect(isTransportError('boom goes the agent')).toBe(false);
    expect(isTransportError('mock failure')).toBe(false);
    expect(isTransportError('tests failed: 3 assertion errors in merge.test.ts')).toBe(false);
    expect(isTransportError('no agent adapter for provider "codex"')).toBe(false);
    expect(isTransportError('ENOSPC: no space left on device')).toBe(false);
    expect(isTransportError('EACCES: permission denied')).toBe(false);
  });

  it('leaves quota signals to the limit classifier (429 is not transport)', () => {
    expect(isTransportError('Anthropic API 429: too many requests')).toBe(false);
  });

  // tavya-error bf89b814e9f9c739 (2026-12-03): OpenRouter's error envelope, relayed by
  // OpenCode as a JSON-RPC "Internal error", names its status only as a JSON field.
  // The text matcher wants "HTTP 502"/"status 502", so the turn stopped for a person.
  it.each([
    ['OpenRouter (the production message)', 'opencode ACP turn failed: Internal error: {"code":502,"message":"Network connection lost.","metadata":{"error_type":"provider_unavailable"}}'],
    ['OpenRouter, a type alone', 'Internal error: {"message":"Upstream went away","metadata":{"error_type":"provider_unavailable"}}'],
    ['OpenRouter, nested error', 'Provider returned error {"error":{"code":503,"message":"No instances available"}}'],
    ['Google', 'Internal error: [Google] {"error":{"code":503,"message":"The model is temporarily busy.","status":"UNAVAILABLE"}}'],
    ['Google, deadline', '{"error":{"code":504,"status":"DEADLINE_EXCEEDED","message":"Deadline expired before operation could complete."}}'],
    ['Anthropic api_error', 'Internal error: {"type":"error","error":{"type":"api_error","message":"Unexpected problem"}}'],
    ['a status field', 'request failed {"status":502,"detail":"bad upstream"}'],
  ])('recognizes a provider\'s JSON error envelope that names a transient failure: %s', (_name, message) => {
    expect(isTransportError(message)).toBe(true);
    expect(isTransportError(new ProviderStreamError(message))).toBe(true);
  });

  it.each([
    ['a refused payload', 'Internal error: {"code":413,"message":"Downloaded image content cannot exceed 30MB","metadata":{"error_type":"payload_too_large"}}'],
    ['a bad request', 'Internal error: {"code":400,"message":"Invalid model","metadata":{"error_type":"invalid_request"}}'],
    ['a JSON-RPC internal error code', 'ACP error {"code":-32603,"message":"Internal error"}'],
    ['a 5xx number in an unrelated field', 'tool output {"rows":503,"elapsed":502}'],
    ['a code that is a string 5xx', '{"code":"502-B","message":"form field"}'],
    ['broken JSON', 'Internal error: {"code":502, "message": oops'],
  ])('does not read other JSON as a transient provider failure: %s', (_name, message) => {
    expect(isTransportError(message)).toBe(false);
  });

  it('leaves a JSON 429 to the limit classifier', () => {
    expect(isTransportError('Internal error: {"code":429,"message":"Rate limit exceeded","metadata":{"error_type":"rate_limit"}}')).toBe(false);
  });

  it('recognizes E2B ConnectRPC stream termination as transport failure', () => {
    expect(isTransportError('2: [unknown] terminated')).toBe(true);
    expect(isTransportError('process terminated')).toBe(false);
  });
});

// #1079: an agent harness stopped by a signal from outside its turn (tests/agent-stop-signal.test.ts).
// Task #1250: a turn whose model provider was temporarily unavailable is waited
// out and continued; nothing else is. Structure first, wording as a fallback,
// for every harness's way of relaying it.
describe('modelProviderUnavailable', () => {
  const opencode502 = 'opencode ACP turn failed: Internal error: {"code":502,"message":"Network connection lost.","metadata":{"error_type":"provider_unavailable"}}';
  it.each([
    // OpenCode/OpenRouter (nonvf#6): the envelope inside the text, also behind a sandbox wrapper.
    ['OpenRouter 502 provider_unavailable', new Error(opencode502), '502 Network connection lost.'],
    ['the same from a sandbox', new SandboxProviderFailure(new ProviderStreamError(opencode502)), '502 Network connection lost.'],
    ['OpenRouter error_type only', new Error('Internal error: {"message":"No endpoints","metadata":{"error_type":"provider_unavailable"}}'), 'provider_unavailable'],
    // Claude Code: Anthropic's 529 envelope, and its own words for a dropped connection.
    ['Anthropic 529 overloaded', new Error('Claude provider transport interruption: API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'), 'overloaded_error Overloaded'],
    ['Anthropic 500 api_error', new Error('API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}'), 'api_error Internal server error'],
    ['Claude Code connection error', new Error('Claude provider transport interruption: API Error: Connection error.'), 'API Error: Connection error'],
    ['Claude Code timeout', new Error('Claude provider transport interruption: API Error: Request timed out.'), 'API Error: Request timed out'],
    // Codex: its reconnect banner and the Responses API's server error.
    ['Codex reconnects spent', new Error('codex app-server turn failed: Reconnecting... 5/5 (stream disconnected before completion: error sending request)'), 'Reconnecting... 5/5'],
    ['Codex serverOverloaded', new Error('codex app-server turn failed (failed): {"message":"Our servers are busy","codexErrorInfo":"serverOverloaded"}'), 'serverOverloaded'],
    ['OpenAI server_error', new Error('OpenAI Responses API stream error: {"error":{"type":"server_error","message":"The server had an error"}}'), 'server_error The server had an error'],
    // Google through OpenCode: gRPC status words.
    ['Google 503 UNAVAILABLE', new Error('Internal error: {"error":{"code":503,"message":"The model is overloaded.","status":"UNAVAILABLE"}}'), '503 UNAVAILABLE The model is overloaded.'],
    // A structured status on the error object itself, and a gateway timeout in words.
    ['a typed 503', Object.assign(new Error('upstream failed'), { status: 503 }), '503 upstream failed'],
    ['HTTP 504 in words', new Error('unexpected status 504 Gateway Timeout'), 'unexpected status 504'],
    // The provider's stream broke (Freehand and OpenCode relay it as a ProviderStreamError).
    ['a dropped provider stream', new ProviderStreamError('opencode ACP turn failed: socket hang up'), 'its connection dropped'],
    // A request left silent through its retry (task #1243's stall guard).
    ['a stalled request', new ModelRequestStalled('OpenRouter', 300_000), 'no answer for 5 minutes'],
  ])('%s', (_name, error, reason) => {
    expect(modelProviderUnavailable(error)).toBe(reason);
  });

  it.each([
    ['a rate limit (429)', new Error('API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limited"}}')],
    ['a usage limit', new Error("You've hit your session limit · resets 3:45pm")],
    ['a key out of credit', new Error('opencode ACP turn failed: Internal error: Key limit exceeded (total limit). Manage it using https://openrouter.ai/keys')],
    ['billing (402)', new Error('Claude provider unknown: API Error: 402 This request requires more credits, or fewer max_tokens.')],
    ['a sign-in', new Error('Failed to authenticate: OAuth token revoked. Please log in again')],
    ['an invalid request', new Error('opencode ACP turn failed: Internal error: [Google] Request contains an invalid argument.')],
    ['a request too large', new Error('opencode ACP turn failed: Internal error: {"code":413,"message":"Downloaded image content cannot exceed 30MB","metadata":{"error_type":"payload_too_large"}}')],
    ['a context overflow', new Error('prompt is too long: 1200000 tokens > 1000000 maximum')],
    ['a policy rejection', new Error('This request was flagged for possible cybersecurity risk')],
    ['a network edge block', new NetworkEdgeBlock('claude', 'Failed to authenticate. API Error: 403 Attention Required! | Cloudflare')],
    // The sandbox's own transport: infrastructure with its own, shorter waits.
    ['a lost sandbox', new Error('Sandbox is probably not running anymore')],
    // Production, 2026-11: E2B's own edge failing a file write is the computer's.
    ['the computer\'s provider answering 503', new Error('E2B file write failed: HTTP 503: upstream connect error or disconnect/reset before headers. reset reason: remote connection failure')],
    ['a dropped socket outside the provider', new Error('read ECONNRESET')],
    ['OpenCode\'s relay closing', new ProviderStreamError('opencode ACP turn failed: ACP connection closed')],
    ['an ordinary error', new Error('TypeError: cannot read properties of undefined')],
  ])('not %s', (_name, error) => {
    expect(modelProviderUnavailable(error)).toBeUndefined();
  });

  it('waits 1, 5, 15 and 30 minutes, each within ±20%', () => {
    expect(PROVIDER_WAIT_MS).toEqual([60_000, 300_000, 900_000, 1_800_000]);
    expect(jitteredWait(60_000, () => 0)).toBe(48_000);
    expect(jitteredWait(60_000, () => 0.5)).toBe(60_000);
    expect(jitteredWait(60_000, () => 0.999999)).toBeLessThanOrEqual(72_000);
  });

  it('gives up in one plain line that names Retry', () => {
    expect(providerOutageGiveUp('502 Network connection lost.', 3_050_000)).toBe(
      'Model provider unavailable (502 Network connection lost): still failing after 4 retries over 51 minutes. '
      + 'Retry continues where the agent left off, or choose another model.');
  });
});

describe('agentStopSignal', () => {
  it('reads the stop from what the SDK and the other adapters report', () => {
    expect(agentStopSignal('Claude Code process exited with code 143')).toBe('SIGTERM');
    expect(agentStopSignal('Claude Code process exited with code 143\nstderr: bye')).toBe('SIGTERM');
    expect(agentStopSignal('Claude Code process terminated by signal SIGTERM')).toBe('SIGTERM');
    expect(agentStopSignal('Claude Code process exited with code 129')).toBe('SIGHUP');
    expect(agentStopSignal('Claude Code process terminated by signal SIGHUP')).toBe('SIGHUP');
    expect(agentStopSignal('codex exec connection terminated before successful completion (signal SIGTERM): x')).toBe('SIGTERM');
    expect(agentStopSignal('codex exec connection terminated before successful completion (exit 143): x')).toBe('SIGTERM');
    // The agent's own failures, and SIGKILL (isResourceKill names memory), are not this.
    for (const own of ['Claude Code process exited with code 1', 'Claude Code process exited with code 2',
      'Claude Code process exited with code 1430', 'Claude Code process terminated by signal SIGKILL', 'npm test: 143 tests passed'])
      expect(agentStopSignal(own)).toBeUndefined();
  });
  it('leaves exit 137 (128 + SIGKILL) to isResourceKill', () => {
    expect(agentStopSignal('Claude Code process exited with code 137')).toBeUndefined();
    expect(isResourceKill('Claude Code process exited with code 137')).toBe(true);
    expect(isResourceKill('Claude Code process exited with code 1370')).toBe(false);
  });
});

describe('isResourceKill (OOM / signal-9 predicate — karmax#4)', () => {
  it('classifies the opaque SDK SIGKILL string the OOM killer produced', () => {
    // The exact string the July-5 activity failed with.
    expect(isResourceKill('Claude Code process terminated by signal SIGKILL')).toBe(true);
  });

  it('recognizes signal-9 and explicit out-of-memory signatures', () => {
    expect(isResourceKill('process terminated by signal 9')).toBe(true);
    expect(isResourceKill('Killed by signal 9')).toBe(true);
    expect(isResourceKill('spawn ENOMEM')).toBe(true);
    expect(isResourceKill('fork failed: Cannot allocate memory')).toBe(true);
    expect(isResourceKill('the host is out of memory')).toBe(true);
    expect(isResourceKill('oom-killed by systemd-oomd')).toBe(true);
  });

  it('does NOT classify ordinary agent/semantic failures as resource kills', () => {
    expect(isResourceKill('boom goes the agent')).toBe(false);
    expect(isResourceKill('tests failed: 3 assertion errors')).toBe(false);
    expect(isResourceKill("You've hit your session limit · resets 3:45pm")).toBe(false);
    expect(isResourceKill('Anthropic API 429: too many requests')).toBe(false);
    // A graceful SIGTERM (cancellation) is not an OOM kill.
    expect(isResourceKill('process terminated by signal SIGTERM')).toBe(false);
  });
});

// Audit R-4 (2026-09-30): AD-7 made every limit a remote sandbox reported an
// ordinary agent error, so a task on an exhausted login retried three times and
// escalated instead of waiting. The host now checks the leased login itself.
describe('network edge blocks (a CDN/WAF page instead of the provider\'s answer)', () => {
  // tavya-error 3263761e3afa5929: what Claude Code reported for Cloudflare's block page.
  const blocked = [
    'Failed to authenticate. API Error: 403 Attention Required! | Cloudflare',
    'API Error: 403 Access denied | api.anthropic.com used Cloudflare to restrict access',
    'API Error: 403 Just a moment...',
    'unexpected status 403 Forbidden: <!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body>Sorry, you have been blocked</body></html>, url: https://chatgpt.com/backend-api/codex/responses',
    'unexpected status 403 Forbidden: error code: 1020',
  ];
  it.each(blocked)('is a network block, never a login or quota verdict: %s', (message) => {
    expect(isNetworkEdgeBlock(message)).toBe(true);
    expect(classifyLimitError(message, { providerOrigin: true })).toEqual({ limited: false });
    expect(classifyProviderTurnError(new ProviderStreamError(message), 'claude').classification.limited).toBe(false);
    expect(isTransportError(message)).toBe(true);
    const typed = providerErrorFromMessage('claude', message);
    expect(typed).toBeInstanceOf(ProviderOutage);
    expect(typed.message).toMatch(/Anthropic's network blocked requests from this computer/);
  });

  it.each([
    'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}',
    'API Error: 403 {"type":"error","error":{"type":"permission_error","message":"OAuth authentication is currently not allowed for this organization."}}',
    'Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.',
    'npm ERR! 403 Forbidden - GET https://registry.npmjs.org/private-pkg',
    'cloudflare wrangler deploy failed: Authentication error [code: 10000]',
  ])('leaves the provider\'s own answers and unrelated text alone: %s', (message) => {
    expect(isNetworkEdgeBlock(message)).toBe(false);
  });

  it('keeps a real sign-in failure a hard credential failure', () => {
    const typed = providerErrorFromMessage('claude', 'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}');
    expect(typed).toBeInstanceOf(ProviderFailure);
    expect((typed as InstanceType<typeof ProviderFailure>).metadata).toMatchObject({ kind: 'credential', permanence: 'hard' });
  });
});

describe('confirmSandboxFailure (limits reported from inside a sandbox)', () => {
  const quota = () => providerFailure('Claude usage limit reached', {
    kind: 'quota', permanence: 'transient', provider: 'claude', source: 'structured', window: '5h', resetHint: 'in 7200s',
  });
  const now = 1_790_000_000_000;
  const snapshot = (session: number, week: number, extra: Partial<UsageSnapshot> = {}): UsageSnapshot => ({ ok: true, at: now,
    session: { pct: session, resetLabel: '3pm', resetAt: now + 3_600_000 }, week: { pct: week, resetLabel: 'Mon', resetAt: now + 86_400_000 }, ...extra });

  it('trusts a limit the host probe confirms, with the reset the probe reports', async () => {
    const result = await confirmSandboxFailure(new SandboxProviderFailure(quota()), async () => snapshot(100, 40), now);
    const { classification, metadata } = classifyProviderTurnError(result);
    expect(classification).toMatchObject({ limited: true, window: '5h', resetHint: 'in 3600s' });
    expect(metadata?.scope).toBeUndefined(); // shared: the coordinator may park the login
    const weekly = classifyProviderTurnError(await confirmSandboxFailure(new SandboxProviderFailure(quota()), async () => snapshot(20, 100), now));
    expect(weekly.classification).toMatchObject({ limited: true, window: 'weekly', resetHint: 'in 86400s' });
  });

  it('keeps an unconfirmed limit to the task, so a sandbox cannot park a shared login', async () => {
    for (const probe of [async () => snapshot(30, 40), async () => ({ ok: false as const, at: now, reason: 'setup-token' }),
      async () => { throw new Error('probe crashed'); }]) {
      const { classification, metadata } = classifyProviderTurnError(await confirmSandboxFailure(new SandboxProviderFailure(quota()), probe, now));
      expect(classification).toMatchObject({ limited: true, taskScoped: true, window: '5h', resetHint: 'in 7200s' });
      expect(metadata?.scope).toBe('task');
    }
  });

  it('confirms a model-specific limit only against that model window, and never parks the login on it', async () => {
    const model = providerFailure('Opus limit reached', { kind: 'quota', permanence: 'transient', provider: 'claude', source: 'structured', window: 'model', note: 'opus' });
    const hit = snapshot(10, 10, { models: [{ name: 'Opus', pct: 100, resetLabel: 'Mon', resetAt: now + 7_200_000 }] });
    const confirmed = classifyProviderTurnError(await confirmSandboxFailure(new SandboxProviderFailure(model), async () => hit, now));
    // Confirmed (the reading's reset), yet the login still serves other models:
    // the task avoids it for this model, the coordinator does not park it.
    expect(confirmed.classification).toMatchObject({ limited: true, window: 'model', note: 'opus', resetHint: 'in 7200s', taskScoped: true });
    expect(confirmed.metadata?.scope).toBe('task');
    const unconfirmed = classifyProviderTurnError(await confirmSandboxFailure(new SandboxProviderFailure(model), async () => snapshot(10, 10), now));
    expect(unconfirmed.metadata?.scope).toBe('task');
    expect(unconfirmed.classification.resetHint).toBeUndefined();
  });

  // auto-rubric#3: Claude Code reports a Fable cap with a rate-limit type the SDK
  // does not name, so it arrives as the login's weekly limit while the login's
  // week is at 57-66%. The turn's model finds the cap that refused it.
  it('reads a full cap of the turn model as a model limit whatever window the sandbox named', async () => {
    const weekly = providerFailure('Claude usage limit reached', { kind: 'quota', permanence: 'transient', provider: 'claude',
      source: 'structured', window: 'weekly', resetHint: 'in 54023s' });
    const reading = snapshot(0, 66, { models: [{ name: 'Fable', pct: 100, resetLabel: 'Nov 26, 12pm', resetAt: now + 36_000_000 }] });
    const seen: unknown[] = [];
    const fable = classifyProviderTurnError(await confirmSandboxFailure(new SandboxProviderFailure(weekly), async () => reading, now,
      'claude-fable-5-2', (r) => { seen.push(r); }));
    expect(fable.classification).toMatchObject({ limited: true, window: 'model', note: 'fable', resetHint: 'in 36000s', taskScoped: true });
    expect(seen).toEqual([reading]);
    // Another model's turn on that login was not refused by the Fable cap.
    const opus = classifyProviderTurnError(await confirmSandboxFailure(new SandboxProviderFailure(weekly), async () => reading, now, 'claude-opus-5-5'));
    expect(opus.classification).toMatchObject({ limited: true, window: 'weekly', resetHint: 'in 54023s', taskScoped: true });
  });

  it('matches per-model windows to model ids and aliases', () => {
    const reading = snapshot(0, 50, { models: [{ name: 'Fable', pct: 100, resetLabel: 'Mon', resetAt: now + 1000 }] });
    expect(cappedModelWindow(reading, 'claude-fable-5-2', now)?.name).toBe('Fable');
    expect(cappedModelWindow(reading, 'fable', now)?.name).toBe('Fable');
    expect(cappedModelWindow(reading, 'claude-opus-5-5', now)).toBeUndefined();
    expect(cappedModelWindow(reading, 'claude-fable-5-2', now + 2000)).toBeUndefined(); // reset since
    expect(modelWindowServes('GPT-5.3-Codex-Spark (week)', 'gpt-5.3-codex-spark')).toBe(true);
  });

  it('keeps a host-side model limit with the task: the login serves other models', () => {
    const { classification, metadata } = classifyProviderTurnError(providerFailure('Claude usage limit reached', {
      kind: 'quota', permanence: 'transient', provider: 'claude', source: 'structured', window: 'model', note: 'fable' }));
    expect(classification).toMatchObject({ limited: true, window: 'model', taskScoped: true });
    expect(metadata?.scope).toBe('task');
  });

  it('flags a hard credential failure only when the host sees the login signed out', async () => {
    const auth = providerFailure('Claude credential rejected (authentication_failed)', { kind: 'credential', permanence: 'hard', provider: 'claude', source: 'structured' });
    const signedOut = classifyProviderTurnError(await confirmSandboxFailure(new SandboxProviderFailure(auth), async () => ({ ok: false as const, at: now, reason: 'logged-out' }), now));
    expect(signedOut.classification).toMatchObject({ limited: true, hard: true });
    expect(signedOut.metadata?.scope).toBeUndefined();
    // A login the host has just used is not signed out: whatever refused the
    // sandbox (a network edge's block, a stale projected token) is retried as
    // infrastructure, never put to a person as a sign-in to redo.
    const healthy = await confirmSandboxFailure(new SandboxProviderFailure(auth), async () => snapshot(10, 10), now);
    expect(healthy).toBeInstanceOf(ProviderOutage);
    expect(classifyProviderTurnError(healthy).classification.limited).toBe(false);
    expect(isTransportError(healthy)).toBe(true);
    expect(healthy.message).toContain('Claude credential rejected (authentication_failed)');
    // A probe that could not tell keeps the report to this task, as before.
    const unknown = classifyProviderTurnError(await confirmSandboxFailure(new SandboxProviderFailure(auth), async () => { throw new Error('probe crashed'); }, now));
    expect(unknown.classification).toMatchObject({ limited: true, hard: true, taskScoped: true });
  });

  // #1803: claude-manyu-old-2's plan had ended. The usage probe read "no usage
  // numbers" (not signed out), so the refusal stayed with the task, which then
  // retried the same login until a person was asked.
  it('flags a refusal the host meets too with its own request, keeping the provider\'s words', async () => {
    const said = 'Claude Code can\'t use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly)';
    const refused = providerFailure(said, { kind: 'credential', permanence: 'hard', provider: 'claude', source: 'structured',
      diagnostic: { code: 'oauth_org_not_allowed', message: said } });
    const noNumbers = async () => ({ ok: false as const, at: now, reason: 'probe-failed: no usage numbers' });
    const asked: string[] = [];
    const confirmed = classifyProviderTurnError(await confirmSandboxFailure(new SandboxProviderFailure(refused), noNumbers, now, undefined, undefined,
      async () => { asked.push('access'); return { refused: { code: 'oauth_org_not_allowed', message: said } }; }));
    expect(asked).toEqual(['access']);
    expect(confirmed.classification).toMatchObject({ limited: true, hard: true, kind: 'credential' });
    expect(confirmed.classification.taskScoped).toBeUndefined();
    expect(confirmed.metadata?.diagnostic).toEqual({ code: 'oauth_org_not_allowed', message: said });
    // The host's own request worked: the login is fine, the sandbox was refused for another reason.
    const works = await confirmSandboxFailure(new SandboxProviderFailure(refused), noNumbers, now, undefined, undefined, async () => ({ ok: true }));
    expect(works).toBeInstanceOf(ProviderOutage);
    // It could not tell: the refusal stays this task's, which moves to another login.
    const unknown = classifyProviderTurnError(await confirmSandboxFailure(new SandboxProviderFailure(refused), noNumbers, now, undefined, undefined, async () => undefined));
    expect(unknown.classification).toMatchObject({ limited: true, hard: true, taskScoped: true });
    // A limit is never put to the access check: it costs a request, and the usage reading decides limits.
    await confirmSandboxFailure(new SandboxProviderFailure(quota()), noNumbers, now, undefined, undefined, async () => { throw new Error('must not ask'); });
  });

  it('leaves a sandbox failure that is not an account limit an ordinary error', async () => {
    const policy = new SandboxProviderFailure(new ProviderStreamError('stream ended'));
    const result = await confirmSandboxFailure(policy, async () => { throw new Error('must not probe'); }, now);
    expect(classifyProviderTurnError(result).classification.limited).toBe(false);
    expect((result as Error).message).toBe('stream ended');
  });
});

// legibench3#18: a conversation larger than the model's window fails the same way
// on every resume, so it is neither transport nor a usage limit.
describe('isUnsendableSession', () => {
  it.each([
    'Claude provider invalid_request: Prompt is too long',
    'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 11922478 tokens > 1000000 maximum"}}',
    "This model's maximum context length is 400000 tokens. However, your messages resulted in 512000 tokens.",
    'context_length_exceeded',
    "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.",
  ])('recognises %s', (message) => {
    expect(isUnsendableSession(message)).toBe(true);
    expect(isTransportError(message)).toBe(false);
    expect(classifyLimitError(message).limited).toBe(false);
  });
  it('leaves an agent\'s own output about long prompts alone', () => {
    expect(isUnsendableSession('npm test: 3 failed')).toBe(false);
  });
  // tavya-error f09e12b58cece40d (2026-11-27): an OpenCode session that had read nine
  // rendered PDF pages sent them all with every request, past OpenRouter's 30 MB of
  // images per request. Resuming it fails the same way, as an overflow does.
  it.each([
    'opencode ACP turn failed: Internal error: {"code":413,"message":"Downloaded image content cannot exceed 30MB","metadata":{"error_type":"payload_too_large"}}',
    'API Error: 413 {"type":"error","error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}',
    'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.12.content.1.image.source.base64: image exceeds 5 MB maximum: 7340032 bytes > 5242880 bytes"}}',
    'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Too many images in request. A maximum of 100 images may be provided."}}',
    '413 Request Entity Too Large',
  ])('recognises a request too large to send: %s', (message) => {
    expect(isUnsendableSession(message)).toBe(true);
    expect(isTransportError(message)).toBe(false);
    expect(classifyLimitError(message).limited).toBe(false);
  });
  it('leaves other refusals and an agent\'s own words alone', () => {
    for (const message of [
      'git push failed: HTTP 413 curl 22 The requested URL returned error: 413',
      'the uploaded file is too large',
      'image.png: 4.2 MB',
      'Rate limit reached: 429 Too Many Requests',
    ]) expect(isUnsendableSession(message)).toBe(false);
  });
  // tavya-error f09e12b58cece40d again (2026-11-30, task_mx3scwjxccfdfc4ba2): a site
  // answered `curl -o cbp_6mo.pdf` with an HTML "Access Denied" page, OpenCode's read
  // tool attached it as application/pdf by its name, and Google refused every request
  // of that session from then on. A fresh session (a person's Retry) went on fine.
  it.each([
    'opencode ACP turn failed: Internal error: [Google] Request contains an invalid argument.',
    'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.4.content.2.document.source.base64.data: The PDF specified was not valid."}}',
    'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Could not process image"}}',
    '400 Unable to process input image. Please retry or report in https://developers.generativeai.google/guide/troubleshooting',
    "400 The image data you provided does not represent a valid image. Please check your input and try again with one of the supported image formats: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'].",
    'Error: 400 You uploaded an unsupported image. Please make sure your image is valid.',
  ])('recognises a session whose content the provider refuses: %s', (message) => {
    expect(isUnsendableSession(message)).toBe(true);
    expect(isTransportError(message)).toBe(false);
    expect(classifyLimitError(message).limited).toBe(false);
  });
  it('tells the fresh session what it was refused for, and how not to repeat it', () => {
    const refused = freshSessionNotice('opencode ACP turn failed: Internal error: [Google] Request contains an invalid argument.');
    expect(refused).toMatch(/refused/);
    expect(refused).toContain('`file <path>`');
    expect(refused).not.toMatch(/larger than|context window/);
    const image = freshSessionNotice('API Error: 400 Could not process image');
    expect(image).toContain('`file <path>`');
    expect(image).not.toMatch(/larger than/);
    const tooLarge = freshSessionNotice('Internal error: {"code":413,"message":"Downloaded image content cannot exceed 30MB"}');
    expect(tooLarge).toMatch(/larger than the model's provider accepts, through the images it had viewed/);
    expect(tooLarge).toMatch(/downscaled/);
    expect(freshSessionNotice('prompt is too long: 1200000 tokens > 1000000 maximum')).toMatch(/outgrew the model's context window/);
  });
});

// #1803: Claude Code's own notices for a subscription login the provider
// refuses. Only the whole notice on the harness's frame counts: an agent
// writing about a payment that is past due must never stop its own turn.
describe('loginRefusalNotice', () => {
  const PLAN_ENDED = 'Claude Code can\'t use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly)';
  it.each([
    PLAN_ENDED,
    `  ${PLAN_ENDED}\n`,
    PLAN_ENDED.replace("can't", 'can\u2019t'),
    'Claude Code can\'t use your Claude subscription, usually because your organization\'s payment is past due, its plan has ended, or you don\'t have a seat that includes Claude Code · Ask an owner of your organization to check the plan at https://claude.ai/admin-settings/billing and your seat at https://claude.ai/admin-settings/members',
    'Claude Code isn\'t included in your plan · Upgrade to Pro to keep going: https://claude.ai/upgrade (if you just paid, try again shortly)',
    'Claude Code can\'t use the Anthropic Console sign-in saved on this computer, usually because it isn\'t for a Console account · Run /login and select "Claude account with subscription"',
  ])('reads Claude Code\'s notice as the login\'s refusal: %s', (text) => {
    expect(loginRefusalNotice('claude', text)).toBe('oauth_org_not_allowed');
  });
  it.each([
    'The customer\'s payment is past due, so their plan has ended. I\'ll email them the billing link.',
    `Here is the error #1687 got:\n${PLAN_ENDED}`,
    `${PLAN_ENDED}\n\nI will look into why.`,
    'Why does Claude Code can\'t use your Claude subscription, usually because the plan has ended?',
    'claude code can\'t use your claude subscription, usually because your plan has ended or a payment is past due',
  ])('leaves an agent\'s own text alone: %s', (text) => {
    expect(loginRefusalNotice('claude', text)).toBeUndefined();
  });
  it('is the harness\'s: another provider\'s text never matches', () => {
    expect(loginRefusalNotice('codex', PLAN_ENDED)).toBeUndefined();
    expect(loginRefusalNotice(undefined, PLAN_ENDED)).toBeUndefined();
  });
  it('reads Codex\'s plan refusal (CodexErrorInfo usageNotIncluded) as hard, and only from the provider', () => {
    const blob = JSON.stringify({ error: { message: 'To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.', codexErrorInfo: 'usageNotIncluded' } });
    expect(classifyLimitError(blob, { providerOrigin: true })).toMatchObject({ limited: true, hard: true });
    // Replayed histories keep what they recorded.
    expect(classifyLimitError(blob, { providerOrigin: true, legacy: true }).limited).toBe(false);
  });
});
