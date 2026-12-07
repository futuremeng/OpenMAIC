/**
 * PBL v2 — Haru card compiler
 *
 * Compiles a PBL scenario role-play character into a Haru voice-model
 * character card: the fixed nine-field dict Haru's `render_card` consumes
 * (`persona`, `name`, `gender`, `backchannel`, `other_name`, `relationship`,
 * `situation`, `boundaries`, `openingLine`), the rendered system prompt, and
 * the `POST /api/session` payload. The stage side (OpenMAIC) owns who the
 * character is; Haru owns how the voice speaks — this module is the seam.
 *
 * Field mapping (see `compileHaruCard`):
 * - `persona` ← `character.persona` woven with the performance rules Haru's
 *   voice needs: no third-person self-narration (the smoke runs showed the
 *   model leaking 「小敏小声说…」-style narration into a voice turn), plus the
 *   beat's private `characterObjective` as a motive-to-act-on line. The
 *   woven rules follow the persona's own language so the card never mixes.
 * - `relationship` ← the scenario's `learnerRole` (the learner's role in the
 *   scene, as the character experiences it).
 * - `other_name` ← the learner's name, when known.
 * - `boundaries` ← `character.boundaries` + the platform's 「不当教练」 rule
 *   (the character never recaps, evaluates, or coaches — that is the
 *   Instructor's job, not the counterpart's).
 * - `openingLine` ← `character.openingLine`, passed through verbatim.
 * - `gender` / `backchannel` ← no source field exists in
 *   `PBLScenarioCharacter`, so they stay unset and `renderHaruCard` skips
 *   them (a card may carry only the necessary fields).
 *
 * `renderHaruCard` mirrors Haru's Python `render_card` (`haru/prompt.py`):
 * fields in `CARD_FIELDS` order, the template's header per field, empty
 * fields skipped, and the `gender`/`backchannel` enums mapped through the
 * template's option labels (unknown labels render as empty → skipped).
 *
 * Template source: Haru's server exposes the same per-language templates at
 * `GET /api/config` → `card_templates`, so a caller with a reachable server
 * may fetch and pass a live template. For the pure-lib path (and tests) the
 * repo keeps a static synced copy in `./card-templates` instead — see that
 * file's header for the sync source.
 *
 * Length policy: Haru's server caps the system prompt at 4000 characters and
 * rejects longer ones with a 400. `buildHaruSessionPayload` reports the
 * overflow by THROWING (`HaruPromptTooLongError`) rather than truncating:
 * silent truncation would amputate the card's tail — `openingLine`, the
 * character's greeting — exactly when the persona is longest, and the caller
 * can shorten the persona at the source once it knows the overflow. Same
 * philosophy as the character distiller: validation validates, it never
 * patches.
 */

import { trimmedPBLText } from '../readers';
import type { PBLScenarioCharacter } from '../types';
import { HARU_CARD_TEMPLATES } from './card-templates';

// ---------------------------------------------------------------------------
// Haru protocol constants (must match haru/server.py, haru/prompt.py)
// ---------------------------------------------------------------------------

/** Mirrors `SYSTEM_PROMPT_MAX_CHARS` in Haru's `server.py`. */
export const HARU_SYSTEM_PROMPT_MAX_CHARS = 4000;

/** Mirrors `DEFAULT_GUIDANCE_SCALE` in Haru's `server.py` (1.7: measured
 *  against Haru's 100 box, 1.5 made cards recite their persona's domain
 *  list as spoken credentials; 1.7 never does). */
export const HARU_DEFAULT_GUIDANCE_SCALE = 1.7;

/** The `guidance_scale` range Haru's `POST /api/session` accepts, in order. */
export const HARU_GUIDANCE_SCALE_RANGE = [1, 2] as const;

/** Card fields in prompt order — mirrors `CARD_FIELDS` in `haru/prompt.py`. */
export const HARU_CARD_FIELDS = [
  'persona',
  'name',
  'gender',
  'backchannel',
  'other_name',
  'relationship',
  'situation',
  'boundaries',
  'openingLine',
] as const;

export type HaruCardField = (typeof HARU_CARD_FIELDS)[number];

/** The nine-field card dict `renderHaruCard` consumes. `gender` /
 *  `backchannel` hold the enum codes the template maps (`female` / `male`,
 *  `low` / `mid` / `high`); every other field is free text. Values are only
 *  emitted when non-blank — blank fields are skipped at render time. */
export type HaruCard = Partial<Record<HaruCardField, string>>;

/** One language's card wording — the shape of an entry in Haru's
 *  `card_templates.json` (`lead`, per-field `headers`, and the `gender` /
 *  `backchannel` option labels). */
export interface HaruCardTemplate {
  lead: string;
  headers: Record<HaruCardField, string>;
  gender?: Record<string, string>;
  backchannel?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Weave-in rules (the platform's voice, in the persona's language)
// ---------------------------------------------------------------------------

type RuleLanguage = 'zh' | 'en';

/** Han-script detection: a persona carrying CJK ideographs gets Chinese
 *  rules. Kana-, hangul-, or Cyrillic-only scripts are not distinguished —
 *  they fall through to the English rules, the same compromise the binary
 *  zh/en rule set makes. */
const HAS_HAN_CHARACTERS = /[\u3400-\u4dbf\u4e00-\u9fff]/;

/** The rules woven into `persona`. The third-person ban is the load-bearing
 *  one: Haru voices the card's words directly, so 「小敏小声说…」-style
 *  self-narration leaks into speech as narration instead of being performed. */
const HARU_PERSONA_RULES: Record<RuleLanguage, string> = {
  zh: '表演规则：你的每一句话都会由语音模型直接读出，所以你只能以第一人称开口——绝不用第三人称旁白描述自己的言行（例如「小敏小声说……」这类自我叙述），动作和情绪只通过语气、停顿自然带出，不要写成旁白或舞台提示。',
  en: 'Performance rule: every word you say is spoken directly by a voice model, so you only ever speak in the first person — never narrate your own actions in the third person (no "Xiao Min murmurs quietly…" style self-narration); let tone and pauses carry manner and emotion instead of writing them as narration or stage directions.',
};

/** The beat's private `characterObjective`, woven as a motive to act on —
 *  same stance as the text runtime's `## Your private aim this beat`,
 *  re-voiced for a card the model reads as one persona blob. */
const HARU_BEAT_OBJECTIVE_LINES: Record<RuleLanguage, (objective: string) => string> = {
  zh: (objective) =>
    `私下动机：${objective}。这是你只想用行动表达、不说出口、不评估对方的动机——通过你在戏内的言行自然体现，绝不当着对方面宣布、复述、评估或引导对方达成它。`,
  en: (objective) =>
    `Private motive: ${objective}. This is a motive you act on only through what you do — never say it out loud, never evaluate the other person on it: let it show through your in-scene words and actions, never announce, recite, evaluate, or coach the other person toward it.`,
};

/** The platform rule appended to every card's `boundaries`: the counterpart
 *  is never a coach (recaps / evaluations / advice belong to the
 *  Instructor), so role purity survives the voice hand-off. */
const HARU_BOUNDARY_RULES: Record<RuleLanguage, string> = {
  zh: '你永远不当教练：不复盘刚才的对话、不评估对方的表现、不给建议或提示，始终保持戏内身份。',
  en: "You are never a coach: do not recap the conversation, do not evaluate the other person's performance, and do not offer advice or hints — stay in character at all times.",
};

/** Rules must not language-mix with the persona they are woven into, so a
 *  persona carrying Han characters gets Chinese rules and any other
 *  non-empty persona gets English rules. `language` (a BCP-47 code such as
 *  `zh-CN`) only decides when the persona is blank and there is nothing to
 *  match. */
function resolveRuleLanguage(language: string | undefined, persona: string): RuleLanguage {
  if (HAS_HAN_CHARACTERS.test(persona)) return 'zh';
  if (persona !== '') return 'en';
  const subtag = trimmedPBLText(language).toLowerCase().split(/[-_]/)[0];
  return subtag === 'zh' ? 'zh' : 'en';
}

// ---------------------------------------------------------------------------
// compileHaruCard
// ---------------------------------------------------------------------------

/** What the compiler needs: the scenario character to voice, plus the scene
 *  facts Haru's card carries but the character object does not — who the
 *  learner is to the character, the learner's name, and the current beat's
 *  private objective. */
export interface HaruCompileInput {
  character: PBLScenarioCharacter;
  /** The scenario's `learnerRole` — the learner's role in the scene. */
  learnerRole?: string;
  /** The learner's name, when known. */
  learnerName?: string;
  /** The current role-play beat's `characterObjective`, when authored. */
  beatObjective?: string;
  /** BCP-47 code of the scene language; only consulted when `persona` is
   *  blank (a non-blank persona's own script wins — see
   *  `resolveRuleLanguage`). */
  language?: string;
}

/** Compile the scenario character into the Haru card dict. Only non-blank
 *  fields are emitted; `gender` / `backchannel` have no source field and are
 *  never set here (the card may legitimately carry just the necessary
 *  fields). */
export function compileHaruCard(input: HaruCompileInput): HaruCard {
  const character = input.character;
  const ruleLanguage = resolveRuleLanguage(input.language, trimmedPBLText(character.persona));

  const personaParts = [trimmedPBLText(character.persona), HARU_PERSONA_RULES[ruleLanguage]];
  const beatObjective = trimmedPBLText(input.beatObjective);
  if (beatObjective) personaParts.push(HARU_BEAT_OBJECTIVE_LINES[ruleLanguage](beatObjective));

  const boundariesParts = [
    trimmedPBLText(character.boundaries),
    HARU_BOUNDARY_RULES[ruleLanguage],
  ].filter((part) => part !== '');

  const card: HaruCard = {};
  const persona = personaParts.filter((part) => part !== '').join('\n\n');
  if (persona) card.persona = persona;
  const name = trimmedPBLText(character.name);
  if (name) card.name = name;
  const relationship = trimmedPBLText(input.learnerRole);
  if (relationship) card.relationship = relationship;
  const otherName = trimmedPBLText(input.learnerName);
  if (otherName) card.other_name = otherName;
  const situation = trimmedPBLText(character.situation);
  if (situation) card.situation = situation;
  if (boundariesParts.length > 0) card.boundaries = boundariesParts.join('\n');
  const openingLine = trimmedPBLText(character.openingLine);
  if (openingLine) card.openingLine = openingLine;
  return card;
}

// ---------------------------------------------------------------------------
// renderHaruCard (mirrors haru/prompt.py::render_card)
// ---------------------------------------------------------------------------

/** Resolve a built-in template by language code, accepting BCP-47 subtags
 *  (`zh-CN` → `zh`). Returns `undefined` for unsupported languages — the
 *  caller then either fetches the live template from Haru's `/api/config` or
 *  supplies one explicitly. */
export function resolveHaruCardTemplate(
  language: string | undefined,
): HaruCardTemplate | undefined {
  const subtag = trimmedPBLText(language).toLowerCase().split(/[-_]/)[0];
  return subtag ? HARU_CARD_TEMPLATES[subtag] : undefined;
}

/** Render the card into the system-prompt text, mirroring Haru's Python
 *  `render_card`: the template's lead sentence, then each field in
 *  `HARU_CARD_FIELDS` order as `header` + value, skipping blanks. The
 *  `gender` / `backchannel` enums map through the template's option labels;
 *  a value the template does not know renders as empty and is skipped (same
 *  as Haru's `template[key].get(value, "")`). */
export function renderHaruCard(card: HaruCard, template: HaruCardTemplate): string {
  const lines = [template.lead];
  for (const key of HARU_CARD_FIELDS) {
    // `||` rather than `??` to mirror Python's `card.get(key) or ""`: a
    // falsy value (empty string, 0) reads as blank, never as text.
    let value = String(card[key] || '').trim();
    if (key === 'gender' || key === 'backchannel') {
      value = template[key]?.[value] ?? '';
    }
    if (value) lines.push(template.headers[key], value);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// buildHaruSessionPayload
// ---------------------------------------------------------------------------

/** Thrown when the rendered card exceeds Haru's system-prompt cap. Carries
 *  the concrete length so the caller can report or shorten at the source
 *  (the persona dominates card length) instead of re-rendering to find it. */
export class HaruPromptTooLongError extends Error {
  constructor(
    message: string,
    public readonly length: number,
    public readonly maxChars: number,
  ) {
    super(message);
    this.name = 'HaruPromptTooLongError';
  }
}

export interface HaruSessionPayloadInput {
  card: HaruCard;
  /** The language template to render with. When omitted, resolved from
   *  `language` via `resolveHaruCardTemplate`; a caller with a reachable
   *  Haru server may instead fetch the live template from `/api/config`. */
  template?: HaruCardTemplate;
  /** A `reference_audio_id` already uploaded via Haru's
   *  `POST /api/reference_audio` (WAV body → `{ id }`). Omitted when blank —
   *  the session then runs without a cloned voice reference. */
  referenceAudioId?: string;
  /** BCP-47 code for template resolution; see `template`. */
  language?: string;
  /** Voice guidance; clamped into Haru's accepted range, defaults to
   *  Haru's `DEFAULT_GUIDANCE_SCALE`. */
  guidanceScale?: number;
}

/** The `POST /api/session` body: `{ system_prompt, reference_audio_id?,
 *  guidance_scale }` as Haru's server reads it. */
export interface HaruSessionPayload {
  system_prompt: string;
  reference_audio_id?: string;
  guidance_scale: number;
}

function clampGuidanceScale(value: number | undefined): number {
  const [min, max] = HARU_GUIDANCE_SCALE_RANGE;
  const raw =
    typeof value === 'number' && Number.isFinite(value) ? value : HARU_DEFAULT_GUIDANCE_SCALE;
  return Math.min(max, Math.max(min, raw));
}

/** Render the card and shape the session payload, enforcing Haru's 4000-char
 *  system-prompt cap by throwing `HaruPromptTooLongError` on overflow (see
 *  the module header for why not to truncate). */
export function buildHaruSessionPayload(input: HaruSessionPayloadInput): HaruSessionPayload {
  const template = input.template ?? resolveHaruCardTemplate(input.language);
  if (!template) {
    throw new Error(
      `No Haru card template for language ${JSON.stringify(trimmedPBLText(input.language))}; ` +
        `pass \`template\`, a supported \`language\` (${Object.keys(HARU_CARD_TEMPLATES).join(', ')}), ` +
        `or fetch the live templates from Haru's /api/config.`,
    );
  }
  const systemPrompt = renderHaruCard(input.card, template);
  if (systemPrompt.length > HARU_SYSTEM_PROMPT_MAX_CHARS) {
    throw new HaruPromptTooLongError(
      `The rendered Haru card is ${systemPrompt.length} characters, over the ` +
        `${HARU_SYSTEM_PROMPT_MAX_CHARS}-character system-prompt cap — shorten the character's ` +
        `persona (it dominates the card length).`,
      systemPrompt.length,
      HARU_SYSTEM_PROMPT_MAX_CHARS,
    );
  }
  const payload: HaruSessionPayload = {
    system_prompt: systemPrompt,
    guidance_scale: clampGuidanceScale(input.guidanceScale),
  };
  const referenceAudioId = trimmedPBLText(input.referenceAudioId);
  if (referenceAudioId) payload.reference_audio_id = referenceAudioId;
  return payload;
}
