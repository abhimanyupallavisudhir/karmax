export function splitStatements(sql: string): string[];
export function translate(statement: string): { skip?: boolean; sql?: string; forcedParams?: unknown[] };
export const PREPARED_STATEMENT_LIMIT: number;
export function prepareStatement(sql: string): Readonly<{ skip?: boolean; sql?: string; forcedParams?: unknown[]; statements: number; control: boolean }>;
export function preparedStatementCount(): number;
