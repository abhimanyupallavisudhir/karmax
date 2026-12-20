export const PACKAGE: string;
export const REPOSITORY: string;
export const PLATFORMS: string[];
export const MAX_AGE_HOURS: number;
export function releaseAssets(): string[];
export function releaseNotes(changelog: string, version: string): string;
export function parseVersion(version: string): number[];
export function compareVersions(a: string, b: string): number;
export function newestVersion(versions: string[]): string | undefined;
export function nextCliVersion(input: { floor: string; released: string[]; shippedChanged: boolean }): { version: string; release: boolean };
export function releaseProblems(input: {
  now: number; maxAgeHours?: number;
  latest: { version: string; publishedAt: number; gitHead?: string };
  unreleased: { sha: string; at: number; subject: string }[];
  releaseAssets: string[] | null;
}): string[];
export function writeCliVersion(root: string, version: string): void;
export function npmVersions(fetcher?: typeof fetch): Promise<{ version: string; gitHead?: string; publishedAt: number }[]>;
