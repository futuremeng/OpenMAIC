/**
 * Shared constants for agent profile generation.
 *
 * Used by the agent-profiles generation step, the agent tools and the
 * editor's agent operations to keep colors / avatars in sync.
 */

/** Color palette cycled for generated agents */
export const AGENT_COLOR_PALETTE = [
  '#247bab',
  '#10b981',
  '#f59e0b',
  '#ec4899',
  '#06b6d4',
  '#237458',
  '#f97316',
  '#14b8a6',
  '#e11d48',
  '#2a5c90',
  '#84cc16',
  '#6c31bb',
] as const;

/**
 * Default avatar paths cycled for generated agents.
 *
 * Every entry MUST correspond to a file that exists under `public/avatars/`.
 */
export const AGENT_DEFAULT_AVATARS = [
  '/avatars/teacher.png',
  '/avatars/assist.png',
  '/avatars/curious.png',
  '/avatars/thinker.png',
  '/avatars/note-taker.png',
  '/avatars/teacher-2.png',
  '/avatars/assist-2.png',
  '/avatars/curious-2.png',
  '/avatars/thinker-2.png',
  '/avatars/note-taker-2.png',
] as const;
