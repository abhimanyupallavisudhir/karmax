/** Is `name` a program on PATH (Linux)? */
export function onPath(name: string, env?: NodeJS.ProcessEnv): boolean;
export interface RaiseCommand { program: string; args: string[]; ok?(stdout: string): boolean }
/** What to run to raise the window titled `title` of Chrome's process `pid`, in order; empty: this desktop offers nothing. */
export function raiseCommands(options: { title?: string; pid?: number; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; has?: (name: string) => boolean }): RaiseCommand[];
/** Try each command; never throws. `how` names the program that raised it. */
export function raiseWindow(options: {
  title?: string; pid?: number; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; has?: (name: string) => boolean;
  run?: (program: string, args: string[]) => Promise<{ code: number; stdout: string }>;
}): Promise<{ raised: boolean; how?: string }>;
