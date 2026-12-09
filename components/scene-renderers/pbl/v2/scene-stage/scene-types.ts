/**
 * PBL v2 — Scene-visual sanitization (SCENARIO ONLY, increment 5).
 *
 * The scene backdrop is driven entirely by the design-time, LLM-authored
 * `scenario.sceneVisual` (a project-wide caption + free-form palette + emoji
 * motifs that fit ALL roleplay stages). This module only SANITIZES that spec
 * into render-safe values with neutral fallbacks, so a missing / malformed
 * value (e.g. an older package with no sceneVisual) can never break the view.
 * Pure + deterministic — no enumeration, no keyword guessing, no network.
 */

import type { PBLSceneVisual } from '@/lib/pbl/v2/types';
import { trimmedPBLText } from '@/lib/pbl/v2/readers';

export interface SanitizedSceneVisual {
  /** Background gradient top colour (hex). */
  readonly bg1: string;
  /** Background gradient bottom colour (hex). */
  readonly bg2: string;
  /** Accent colour for glows / motifs (hex). */
  readonly accent: string;
  /** 0–4 emoji motifs (already trimmed / capped). */
  readonly motifs: readonly string[];
  /** Optional project-wide scene caption. */
  readonly caption?: string;
}

/** 武大 VI 的舞台底——珞珈蓝夜/珞珈蓝昼两套,珞珈绿/珞珈绿亮版作光晕。
 *  课程数据没写 bg1/bg2 时按明暗选这套;写了就用课程自己的。 */
const FALLBACK = {
  dark: { bg1: '#0d2240', bg2: '#001b40', accent: '#4a9679' },
  light: { bg1: '#d9e6f2', bg2: '#c2d5e9', accent: '#115740' },
} as const;

const HEX = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function hex(value: unknown, fallback: string): string {
  const v = trimmedPBLText(value);
  return v && HEX.test(v) ? v : fallback;
}

/** Coerce a (possibly missing/malformed) sceneVisual into render-safe values.
 *  Always returns a complete, valid object — never throws. */
export function sanitizeSceneVisual(
  visual: PBLSceneVisual | undefined,
  dark = true,
): SanitizedSceneVisual {
  const fb = dark ? FALLBACK.dark : FALLBACK.light;
  const motifs = (visual?.motifs ?? [])
    .map((m) => (typeof m === 'string' ? m.trim() : ''))
    .filter((m) => m.length > 0 && m.length <= 8)
    .slice(0, 4);
  const caption = trimmedPBLText(visual?.caption);
  return {
    bg1: hex(visual?.bg1, fb.bg1),
    bg2: hex(visual?.bg2, fb.bg2),
    accent: hex(visual?.accent, fb.accent),
    motifs,
    caption: caption && caption.length > 0 ? caption.slice(0, 80) : undefined,
  };
}
