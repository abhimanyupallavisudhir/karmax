/**
 * Which MCP protocol revision tavya speaks with a server it connects to
 * (wiki features/mcp-support). Over Streamable HTTP the client asks first
 * (`server/discover`): a server that lists 2026-07-28 is spoken to in that
 * revision (no session, capabilities on every request, questions to the person
 * as `input_required` results); one that does not answer it keeps the
 * 2025-11-25 `initialize` session, until servers drop it. The legacy HTTP+SSE
 * transport and stdio servers stay on 2025-11-25: SSE has no 2026 binding,
 * and probing a stdio server costs a second process (or a stall) per start
 * for servers that, today, all speak 2025-11-25.
 *
 * Imports only the SDK's types: the task's runner bundles this file.
 */
import type { ClientOptions, JsonSchemaValidatorResult } from '@modelcontextprotocol/client';

export const CLIENT_INFO = { name: 'tavya', version: '1' } as const;

/** Rounds of questions (`input_required`) a server may ask within one call before tavya stops. */
export const INPUT_ROUNDS = 5;

/** How a connection negotiates: `auto` (probe, fall back) over Streamable HTTP; 2025-11-25 otherwise. */
export function negotiation(transport: 'http' | 'sse' | 'stdio', probeMs: number): ClientOptions['versionNegotiation'] {
  return transport === 'http' ? { mode: 'auto', probe: { timeoutMs: probeMs } } : { mode: 'legacy' };
}

/** The shared host never compiles a server's JSON Schema (or its regular
 * expressions): output schemas are passed on, not checked, there. */
export const UNCHECKED_SCHEMAS: NonNullable<ClientOptions['jsonSchemaValidator']> = {
  getValidator<T>() { return (data: unknown): JsonSchemaValidatorResult<T> => ({ valid: true, data: data as T, errorMessage: undefined }); },
};
