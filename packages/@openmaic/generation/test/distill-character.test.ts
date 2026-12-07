import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  CharacterDistillError,
  distillCharacter,
  type AICallFn,
  type CharacterDistillInput,
} from '@openmaic/generation';
import { validateCharacterDistillOutput } from '../src/pbl/distill-character.js';

interface DistillFixture {
  input: CharacterDistillInput;
  llmResponse: {
    character: {
      name?: string;
      persona?: string;
      situation?: string;
      boundaries?: string;
      openingLine?: string;
    };
    sampleLines?: string[];
    beatObjectives?: Array<{ beatIndex: number; characterObjective: string }>;
    notes?: string;
  };
}

function loadFixture(): DistillFixture {
  return JSON.parse(
    readFileSync(new URL('./fixtures/distill-character-luoyu.json', import.meta.url), 'utf8'),
  ) as DistillFixture;
}

describe('character-settings distillation (陈鲁豫 worked example)', () => {
  it('distills the fixture into the runtime character card', async () => {
    const fixture = loadFixture();
    const aiCall = vi.fn<AICallFn>().mockResolvedValue(JSON.stringify(fixture.llmResponse));
    const result = await distillCharacter(fixture.input, aiCall);

    expect(aiCall).toHaveBeenCalledTimes(1);
    // The language policy reaches the system prompt and the grounding material
    // reaches the user prompt — the split the module documents.
    expect(aiCall.mock.calls[0][0]).toContain('zh-CN');
    expect(aiCall.mock.calls[0][1]).toContain('真的吗？');
    expect(result).toEqual({
      character: fixture.llmResponse.character,
      sampleLines: fixture.llmResponse.sampleLines,
      beatObjectives: fixture.llmResponse.beatObjectives,
      notes: fixture.llmResponse.notes,
    });
    expect(result.beatObjectives?.map((objective) => objective.beatIndex)).toEqual([0, 1, 2]);
  });

  it('trims fields, omits blank optionals, caps sampleLines, and drops invalid beat indices', async () => {
    const fixture = loadFixture();
    const base = fixture.llmResponse;
    const response = {
      ...base,
      character: {
        ...base.character,
        name: `  ${base.character.name}  `,
        persona: `  ${base.character.persona}  `,
        situation: `  ${base.character.situation}  `,
        boundaries: '   ',
        openingLine: '',
      },
      sampleLines: [...(base.sampleLines ?? []), 'extra-1', 'extra-2', 'extra-3'],
      beatObjectives: [
        ...(base.beatObjectives ?? []),
        { beatIndex: 0, characterObjective: 'duplicate of beat 0' },
        { beatIndex: 9, characterObjective: 'out of range' },
        { beatIndex: -1, characterObjective: 'negative' },
        { beatIndex: 1.5, characterObjective: 'non-integer' },
        { beatIndex: 2, characterObjective: '   ' },
      ],
    };
    const result = await distillCharacter(fixture.input, async () => JSON.stringify(response));

    expect(result.character).toEqual({
      name: base.character.name,
      persona: base.character.persona,
      situation: base.character.situation,
    });
    expect(result.sampleLines).toHaveLength(5);
    expect(result.sampleLines?.slice(0, base.sampleLines?.length ?? 0)).toEqual(base.sampleLines);
    // Duplicates, out-of-range, non-integer, and blank-objective entries are
    // all dropped; the valid ones survive in order.
    expect(result.beatObjectives).toEqual(base.beatObjectives);
    expect(result.notes).toBe(base.notes);
  });

  it('throws with concrete gap messages when required fields are missing', async () => {
    const fixture = loadFixture();
    const noPersona = {
      ...fixture.llmResponse,
      character: { name: '陈鲁豫', situation: '录影棚里，访谈即将开始。' },
    };
    const missingPersona = await distillCharacter(fixture.input, async () =>
      JSON.stringify(noPersona),
    ).catch((err: unknown) => err);
    expect(missingPersona).toBeInstanceOf(CharacterDistillError);
    expect((missingPersona as CharacterDistillError).gaps).toEqual(['character persona is empty']);
    expect((missingPersona as CharacterDistillError).message).toContain(
      'character persona is empty',
    );

    const emptyCard = await distillCharacter(fixture.input, async () =>
      JSON.stringify({ character: {} }),
    ).catch((err: unknown) => err);
    expect(emptyCard).toBeInstanceOf(CharacterDistillError);
    expect((emptyCard as CharacterDistillError).gaps).toEqual([
      'character name is empty',
      'character persona is empty',
      'character situation is empty',
    ]);
  });

  it('rejects empty source material before any model call', async () => {
    const fixture = loadFixture();
    const aiCall = vi.fn<AICallFn>().mockResolvedValue('{}');
    const error = await distillCharacter({ ...fixture.input, sourceMaterial: '   ' }, aiCall).catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(CharacterDistillError);
    expect((error as CharacterDistillError).gaps).toEqual(['sourceMaterial is empty']);
    expect(aiCall).not.toHaveBeenCalled();
  });

  it('reports an unparseable model response as a gap', async () => {
    const fixture = loadFixture();
    const error = await distillCharacter(fixture.input, async () => '').catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(CharacterDistillError);
    expect((error as CharacterDistillError).gaps).toEqual([
      'model output was not a parseable JSON object',
    ]);
  });

  it('validateCharacterDistillOutput pins the required-field gap wording', () => {
    expect(
      validateCharacterDistillOutput({ character: { name: ' x ', persona: '  ', situation: 'y' } }),
    ).toEqual(['character persona is empty']);
    expect(validateCharacterDistillOutput(null)).toEqual(['character is missing']);
    expect(validateCharacterDistillOutput({})).toEqual(['character is missing']);
  });

  it('keeps the app compatibility barrel on the package function', () => {
    const appBarrel = readFileSync(
      new URL('../../../../lib/pbl/v2/distill-character.ts', import.meta.url),
      'utf8',
    );
    expect(appBarrel).toContain(
      "export { distillCharacter, CharacterDistillError } from '@openmaic/generation';",
    );
  });
});
