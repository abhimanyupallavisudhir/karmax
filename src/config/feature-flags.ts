/**
 * Features that roll out in stages (wiki features/early-access). A
 * user-facing change ships behind a flag here: first to the organizations that
 * asked for early access, then to everyone, then the flag and its `off` path
 * are deleted. The operator moves a flag between stages in Installation →
 * Early access; `stage` is where it starts.
 *
 * Workflow code never reads a flag (replay must not depend on mutable
 * settings): read it in the gateway or an activity, and pass the answer into
 * a workflow as input if one needs it.
 */
export type RolloutStage = 'off' | 'early' | 'on';
export const ROLLOUT_STAGES: readonly RolloutStage[] = ['off', 'early', 'on'];

export interface FeatureFlag {
  /** What it is, as people who opted in see it. */
  title: string;
  /** One sentence: what changes for them. */
  description: string;
  /** The stage it ships in, until the operator moves it. */
  stage: RolloutStage;
  /** A vendor plan whose terms leave hosted use to the operator: the line of
   * those terms the switch's tooltip quotes. */
  terms?: { line: string; url: string };
}

/** The tooltip of a plan's switch: the vendor's terms in one line, and whose call it is. */
export function flagTermsTip(flag: Pick<FeatureFlag, 'terms'>): string | undefined {
  return flag.terms && `${flag.terms.line} Turning it on is the operator's decision.`;
}

/**
 * Plan sign-ins built complete but off until the vendor allows a hosted
 * platform to run them (owner decision 2026-11-30; docs/agent-providers.md
 * § Plan sign-ins behind switches). While a plan's flag is off for an
 * organization it appears nowhere there, and its logins and keys run nothing
 * (provider-registry.ts `planFlag`).
 */
/** Concurrent agents' flag (wiki planned/concurrent-agents). */
export const CONCURRENT_AGENTS_FLAG = 'concurrent-agents';

export const FEATURE_FLAGS: Record<string, FeatureFlag> = {
  // Agents of one task work at the same time (wiki planned/concurrent-agents).
  // Read when a run starts (api.ts): a run keeps the mode it started in.
  'concurrent-agents': {
    title: 'Agents work at the same time',
    description: 'Agents you call into a task start at once, each in its own copy of the code, instead of waiting for each other; their work comes back into the task when they finish.',
    // Early access only (CEO, 2026-12-09), after the end-to-end test (tests/concurrent-agents-e2e.test.ts).
    stage: 'early',
  },
  // New tasks start from their project's ready image (wiki features/ready-images).
  'ready-images': {
    title: 'Ready images',
    description: 'New tasks start from a snapshot of a set-up computer — repositories cloned, install commands run, project data restored — kept per project on your own E2B account.',
    stage: 'early',
  },
  // Agents in people's own browsers through the tavya extension (wiki features/browser-extension).
  'person-browser': {
    title: 'Agents in your own browser',
    description: 'Install the tavya extension in Chrome or Edge, and agents can work in your own browser, with your sign-ins, on the sites you allow.',
    stage: 'early',
  },
  // Agents on people's own screens through the tavya app (wiki features/person-computer-use).
  'person-screen': {
    title: 'Agents on your own screen',
    description: 'Turn on “Let agents use this screen” in the tavya app, and agents can use the apps on your computer while you watch. Touching your mouse or keyboard pauses them; Esc stops them.',
    stage: 'early',
  },
  'supergrok-login': {
    title: 'SuperGrok sign-in',
    description: 'Add a SuperGrok or X Premium subscription in Settings → Agents and run Grok models on it.',
    stage: 'off',
    terms: { line: 'xAI: “You may not share your account credentials or make your account available to anyone else.”',
      url: 'https://x.ai/legal/terms-of-service' },
  },
  'chatgpt-opencode-login': {
    title: 'ChatGPT through OpenCode',
    description: 'Add a ChatGPT Plus or Pro subscription through OpenCode in Settings → Agents and run GPT models on it in OpenCode.',
    stage: 'off',
    terms: { line: 'OpenAI: “You may not share your account credentials or make your account available to anyone else.”',
      url: 'https://openai.com/policies/terms-of-use/' },
  },
  'antigravity-login': {
    title: 'Antigravity',
    description: 'Run Google’s Antigravity CLI as an agent, on a Google AI Pro or Ultra sign-in or a Gemini API key.',
    stage: 'off',
    terms: { line: 'Antigravity’s terms forbid “using the Service in connection with products not provided by us.”',
      url: 'https://antigravity.google/terms' },
  },
  'kimi-code-login': {
    title: 'Kimi Code',
    description: 'Run the Kimi Code CLI as an agent on a Kimi Code plan, and Kimi Code plan keys in OpenCode.',
    stage: 'off',
    terms: { line: 'Kimi: “Kimi Code subscriptions are for personal interactive use only.”',
      url: 'https://www.kimi.com/en/help/kimi-code/community-guidelines' },
  },
  'qwen-coding-plan': {
    title: 'Qwen Coding Plan',
    description: 'Add an Alibaba Cloud Coding Plan key and run its Qwen models in OpenCode.',
    stage: 'off',
    terms: { line: 'Alibaba Cloud rules out “automated scripts, custom application backends, or any non-interactive batch calling scenarios.”',
      url: 'https://www.alibabacloud.com/help/en/model-studio/coding-plan' },
  },
  // A rollout, not a plan: Freehand runs on API keys only (wiki features/freehand-harness).
  'freehand-harness': {
    title: 'Freehand',
    description: 'Run Microsoft Research’s Freehand harness as an agent, on an Anthropic, OpenAI, OpenRouter or Gemini API key.',
    stage: 'off',
  },
};
