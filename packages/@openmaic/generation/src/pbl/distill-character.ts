/**
 * PBL v2 — Character-settings distillation
 *
 * Distills pasted source material about a REAL person (host, journalist,
 * analyst, …) into the project's structured character card — the same
 * field set as `PBLScenarioCharacter` that the role-play runtime voices —
 * plus few-shot style-exemplar lines and private per-beat character
 * objectives. The "蒸馏设定" scheme: a user pastes material, and the
 * platform returns a card they can drop into `scenario.characters`.
 *
 * Pattern (mirrors `./planner-single-call.ts`): `AICallFn` with no tools →
 * `parseJsonResponse` → deterministic validation → deterministic hydration.
 * Single-shot by design — no mid-run retry: the caller (the API route) maps
 * the gaps to a 422 and lets the user re-trigger, so the failure surface
 * stays collapsed to one call + one parse. Validation validates; it never
 * patches — blank optional fields are omitted, invalid beat indices are
 * dropped, and nothing is invented to fill a gap.
 *
 * The prompt split mirrors the single-call planner too: the packaged system
 * prompt (`prompts-pbl/character-distill-system.md`) carries the spec and
 * its only interpolated slot is the content-language policy, while the
 * per-run data — source material, scenario context, existing card, beats —
 * plus the structural validation checklist ride in the user prompt this
 * module builds deterministically.
 */

import { parseJsonResponse } from '../json-repair.js';
import type { AICallFn } from '../pipeline-types.js';
import { trimmedPBLText } from './readers.js';
import { loadPBLV2Prompt } from './prompts/loader.js';

const CHARACTER_DISTILL_PROMPT = 'character-distill-system';

/** Hard cap on the few-shot style-exemplar lines passed through to a result. */
const MAX_SAMPLE_LINES = 5;

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

/** What the platform asks the distiller for: the pasted material about the
 *  real person (the only biographical basis), plus optional context that
 *  scopes the scene without changing the biography. */
export interface CharacterDistillInput {
  /** Pasted biography / interview transcripts / reviews about the person. */
  sourceMaterial: string;
  /** BCP-47 code or free directive; defaults to the source material's language. */
  language?: string;
  /** Scenario context: where the scene happens, what is practised, rules,
   *  the learner's own role. Scene-only facts — not a biographical basis. */
  scenario?: { setting?: string; goal?: string; rules?: string; learnerRole?: string };
  /** An existing card to refine: a starting point, not fact. Every field is
   *  re-grounded in the source material before it is accepted. */
  character?: {
    name?: string;
    persona?: string;
    situation?: string;
    boundaries?: string;
    openingLine?: string;
  };
  /** The scene's beats, in order. `beatObjectives[].beatIndex` indexes here. */
  beats?: Array<{ title: string; description?: string; characterObjective?: string }>;
}

/** The distilled card, in the shape the role-play runtime consumes:
 *  `name`/`persona`/`situation` required, `boundaries`/`openingLine` omitted
 *  when the material grounds none. `sampleLines` / `beatObjectives` / `notes`
 *  are optional extras. Exactly one character — the runtime voices a single
 *  counterpart. */
export interface CharacterDistillResult {
  character: {
    name: string;
    persona: string;
    situation: string;
    boundaries?: string;
    openingLine?: string;
  };
  /** Few-shot style-exemplar lines in the person's voice (≤ 5). */
  sampleLines?: string[];
  /** Private in-scene aims, one per beat, keyed by 0-based beat index. */
  beatObjectives?: Array<{ beatIndex: number; characterObjective: string }>;
  /** Brief rationale: what was grounded in the material vs. inferred. */
  notes?: string;
}

/** Thrown when the model's output cannot be distilled into a usable card.
 *  Carries the concrete validation gaps so the caller can surface them (the
 *  API route maps them to a 422 details string) instead of a bare parse
 *  message — same shape as `PlannerV2Error`'s partial project. */
export class CharacterDistillError extends Error {
  constructor(
    message: string,
    public readonly gaps: string[],
  ) {
    super(message);
    this.name = 'CharacterDistillError';
  }
}

// ---------------------------------------------------------------------------
// LLM output shape
// ---------------------------------------------------------------------------

/** The JSON object the single LLM call must produce. Arrays and indices have
 *  no runtime type guarantees (`parseJsonResponse` only confirms it parsed),
 *  so the lossy fields are typed `unknown` and guarded during hydration. */
interface CharacterDistillLLMOutput {
  character?: {
    name?: string;
    persona?: string;
    situation?: string;
    boundaries?: string;
    openingLine?: string;
  };
  sampleLines?: unknown;
  beatObjectives?: unknown;
  notes?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Deterministic validation (validate, don't fix)
// ---------------------------------------------------------------------------

/** The structural gaps in a parsed distill output, in the wording style of
 *  `plannerCompletionGaps`. Only the required card fields can produce a gap;
 *  the optional extras are lossy-filtered during hydration instead (an invalid
 *  beat index must not sink a valid card). Exported for direct testing. */
export function validateCharacterDistillOutput(
  parsed: CharacterDistillLLMOutput | null | undefined,
): string[] {
  const gaps: string[] = [];
  const character: unknown = isRecord(parsed) ? parsed.character : undefined;
  if (!isRecord(character)) {
    gaps.push('character is missing');
    return gaps;
  }
  if (!trimmedPBLText(character.name)) gaps.push('character name is empty');
  if (!trimmedPBLText(character.persona)) gaps.push('character persona is empty');
  if (!trimmedPBLText(character.situation)) gaps.push('character situation is empty');
  return gaps;
}

// ---------------------------------------------------------------------------
// User prompt (per-run data + the structural validator checklist)
// ---------------------------------------------------------------------------

function appendOptionalField(lines: string[], label: string, value: string | undefined): void {
  const text = trimmedPBLText(value);
  if (text) lines.push(`- ${label}: ${text}`);
}

function buildDistillUserPrompt(input: CharacterDistillInput, sourceMaterial: string): string {
  const sections: string[] = [
    'Distill the character card now. Output the single JSON object described in the system prompt — no prose, no code fences.',
    '',
    '## Source material',
    sourceMaterial,
  ];

  const scenarioLines: string[] = [];
  if (input.scenario) {
    appendOptionalField(scenarioLines, 'setting', input.scenario.setting);
    appendOptionalField(scenarioLines, 'goal', input.scenario.goal);
    appendOptionalField(scenarioLines, 'rules', input.scenario.rules);
    appendOptionalField(scenarioLines, 'learnerRole', input.scenario.learnerRole);
  }
  if (scenarioLines.length > 0) {
    sections.push(
      '',
      '## Scenario context (scene-only facts; the source material above remains the only biographical basis)',
      ...scenarioLines,
    );
  }

  const existingLines: string[] = [];
  if (input.character) {
    appendOptionalField(existingLines, 'name', input.character.name);
    appendOptionalField(existingLines, 'persona', input.character.persona);
    appendOptionalField(existingLines, 'situation', input.character.situation);
    appendOptionalField(existingLines, 'boundaries', input.character.boundaries);
    appendOptionalField(existingLines, 'openingLine', input.character.openingLine);
  }
  if (existingLines.length > 0) {
    sections.push(
      '',
      '## Existing character card to refine (a starting point, not fact — re-ground every field in the source material)',
      ...existingLines,
    );
  }

  const beats = Array.isArray(input.beats) ? input.beats : [];
  if (beats.length > 0) {
    sections.push('', '## Scene beats (0-based indices for beatObjectives)');
    beats.forEach((beat, index) => {
      const title = trimmedPBLText(beat?.title);
      sections.push('', `### Beat ${index}${title ? `: ${title}` : ''}`);
      const description = trimmedPBLText(beat?.description);
      if (description) sections.push(description);
      const draftObjective = trimmedPBLText(beat?.characterObjective);
      if (draftObjective) {
        sections.push(`- draft characterObjective to refine (not to discard): ${draftObjective}`);
      }
    });
  }

  const checklist = [
    'character has non-empty name, persona, and situation, and every claim in them traces to the source material',
    'situation holds only the learner-visible starting circumstance — no fact a later beat is designed to make them uncover',
    'every sampleLine is a plausible utterance in the character voice, never meta-commentary; 3-5 lines, or fewer rather than padded',
    'every beatObjectives[].beatIndex is a 0-based index into the beat list above, and each characterObjective is a private in-scene aim the character acts on — never a line to say, evaluate, or coach',
    'output is exactly one JSON object: first character {, last character }',
  ]
    .map((item) => `- ${item}`)
    .join('\n');
  sections.push('', 'Before output, verify it passes this exact structural validator:', checklist);

  return sections.join('\n');
}

// ---------------------------------------------------------------------------
// Deterministic hydration (trim, omit blanks, cap, drop invalid — never fix)
// ---------------------------------------------------------------------------

function hydrateCharacter(source: unknown): CharacterDistillResult['character'] {
  const record = isRecord(source) ? source : {};
  const character: CharacterDistillResult['character'] = {
    name: trimmedPBLText(record.name),
    persona: trimmedPBLText(record.persona),
    situation: trimmedPBLText(record.situation),
  };
  const boundaries = trimmedPBLText(record.boundaries);
  if (boundaries) character.boundaries = boundaries;
  const openingLine = trimmedPBLText(record.openingLine);
  if (openingLine) character.openingLine = openingLine;
  return character;
}

function hydrateSampleLines(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const lines = value
    .map((entry) => trimmedPBLText(entry))
    .filter((line) => line !== '')
    .slice(0, MAX_SAMPLE_LINES);
  return lines.length > 0 ? lines : undefined;
}

function hydrateBeatObjectives(
  value: unknown,
  beats: CharacterDistillInput['beats'],
): Array<{ beatIndex: number; characterObjective: string }> | undefined {
  const beatCount = Array.isArray(beats) ? beats.length : 0;
  if (!Array.isArray(value) || beatCount === 0) return undefined;
  const seen = new Set<number>();
  const objectives: Array<{ beatIndex: number; characterObjective: string }> = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const beatIndex = entry.beatIndex;
    if (typeof beatIndex !== 'number' || !Number.isInteger(beatIndex)) continue;
    if (beatIndex < 0 || beatIndex >= beatCount || seen.has(beatIndex)) continue;
    const characterObjective = trimmedPBLText(entry.characterObjective);
    if (characterObjective === '') continue;
    seen.add(beatIndex);
    objectives.push({ beatIndex, characterObjective });
  }
  return objectives.length > 0 ? objectives : undefined;
}

function hydrateDistillOutput(
  parsed: CharacterDistillLLMOutput,
  input: CharacterDistillInput,
): CharacterDistillResult {
  const result: CharacterDistillResult = { character: hydrateCharacter(parsed.character) };
  const sampleLines = hydrateSampleLines(parsed.sampleLines);
  if (sampleLines) result.sampleLines = sampleLines;
  const beatObjectives = hydrateBeatObjectives(parsed.beatObjectives, input.beats);
  if (beatObjectives) result.beatObjectives = beatObjectives;
  const notes = trimmedPBLText(parsed.notes);
  if (notes) result.notes = notes;
  return result;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/** Distill `input.sourceMaterial` (+ optional context) into one character
 *  card via a single untooled `AICallFn` call. Throws
 *  `CharacterDistillError` (carrying `gaps`) when the material is empty, the
 *  response is unparseable, or the required card fields are missing. */
export async function distillCharacter(
  input: CharacterDistillInput,
  aiCall: AICallFn,
): Promise<CharacterDistillResult> {
  const sourceMaterial = trimmedPBLText(input.sourceMaterial);
  if (sourceMaterial === '') {
    throw new CharacterDistillError(
      'Character distill was invoked without any source material to ground the card in.',
      ['sourceMaterial is empty'],
    );
  }

  // Language policy: an explicit BCP-47 code / directive wins; otherwise the
  // output follows the source material's language. Same single-source shape
  // the single-call planner feeds `{{language}}`.
  const languagePolicy =
    trimmedPBLText(input.language) || 'Match the language of the source material.';
  const systemPrompt = loadPBLV2Prompt(CHARACTER_DISTILL_PROMPT, { language: languagePolicy });
  const userPrompt = buildDistillUserPrompt(input, sourceMaterial);

  const raw = await aiCall(systemPrompt, userPrompt);
  const parsed = parseJsonResponse<CharacterDistillLLMOutput>(raw);
  if (parsed === null) {
    throw new CharacterDistillError(
      'Character distill model output was not a parseable JSON object.',
      ['model output was not a parseable JSON object'],
    );
  }

  const gaps = validateCharacterDistillOutput(parsed);
  if (gaps.length > 0) {
    throw new CharacterDistillError(
      `Character distill failed to produce a valid character card: ${gaps.join('; ')}`,
      gaps,
    );
  }

  return hydrateDistillOutput(parsed, input);
}
