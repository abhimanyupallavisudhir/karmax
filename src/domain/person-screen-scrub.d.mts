/** Types of src/domain/person-screen-scrub.mjs. */
export declare const PERSON_SCREEN_MARK: 'tavya:person-screen';
export declare const SCRUBBED_TEXT: string;
export declare function scrubPersonScreenshots(value: unknown): number;
export declare function scrubJsonl(text: string): { text: string; replaced: number };
export declare function scrubTree(root: string, since?: number): { files: number; replaced: number };
