export interface PublicJwk { kty: 'EC'; crv: 'P-256'; x: string; y: string }
export interface SealedEnvelope { v: 1; alg: string; kid: string; epk: string; iv: string; ct: string }
export interface SealContext { taskId: string; site: string; kid: string }
export const SEAL_VERSION: 1;
export const SEAL_ALG: string;
export function keyId(publicJwk: PublicJwk): Promise<string>;
export function newRecipientKey(): Promise<{ privateJwk: JsonWebKey; publicJwk: PublicJwk; kid: string }>;
export function sealContext(context: SealContext): Uint8Array;
export function seal(publicJwk: PublicJwk, value: unknown, context: SealContext): Promise<SealedEnvelope>;
export function isEnvelope(value: unknown): value is SealedEnvelope;
export function open(privateJwk: JsonWebKey, envelope: SealedEnvelope, context: SealContext): Promise<any>;
