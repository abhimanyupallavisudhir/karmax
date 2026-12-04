export const CONSEQUENCES: { send: string; purchase: string; delete: string; account: string; post: string; upload: string };
export type Consequence = keyof typeof CONSEQUENCES;
export interface ActionTarget {
  tag?: string; role?: string; label?: string; inputType?: string; autocomplete?: string; href?: string; editable?: boolean; url?: string;
  key?: string; modifiers?: string[];
  form?: { action?: string; method?: string; hasPassword?: boolean; passwordFields?: number; hasCard?: boolean; hasRecipients?: boolean;
    hasMessage?: boolean; hasFile?: boolean; submitLabel?: string };
}
export function classifyAction(action: 'click' | 'key' | 'fill' | 'upload', target?: ActionTarget, declared?: string):
  { kind: Consequence; label: string; why: string } | undefined;
