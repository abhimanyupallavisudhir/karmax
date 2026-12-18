/**
 * How much a generation request and answer may carry (wiki features/generate).
 * Both are JSON with media as base64, so they get limits of their own, well
 * above the gateway's 2 MiB for other bodies and answers: reference images
 * travel inside the request (#1396: a 1.4 MB PNG did not fit), and images
 * and speech come back inside the answer. A video, or another provider's
 * output, never rides in JSON: its bytes stream from …/content into the world.
 */
/** One reference image read from the world, at most. */
export const GENERATION_REFERENCE_MAX_BYTES = 20_000_000;
/** A POST /generations body, at most: a 20 MB reference as base64 fits. */
export const GENERATION_REQUEST_MAX_BYTES = 32 * 1024 * 1024;
/** A generation answer the agent's tool reads, at most (up to 10 images of up to ~9 MB each, as base64). */
export const GENERATION_ANSWER_MAX_BYTES = 128 * 1024 * 1024;
