import { describe, expect, it } from 'vitest';

import type { PBLScenarioCharacter } from '@/lib/pbl/v2/types';
import { HARU_CARD_TEMPLATES } from '@/lib/pbl/v2/haru/card-templates';
import {
  HARU_CARD_FIELDS,
  HARU_DEFAULT_GUIDANCE_SCALE,
  HARU_SYSTEM_PROMPT_MAX_CHARS,
  HaruPromptTooLongError,
  buildHaruSessionPayload,
  compileHaruCard,
  renderHaruCard,
  type HaruCard,
} from '@/lib/pbl/v2/haru/haru-card';

function character(): PBLScenarioCharacter {
  return {
    id: 'char-1',
    name: '小敏',
    persona: '小敏是一个轻声细语的同学，习惯把自己的情绪说小。',
    situation: '期末前下午的校园咖啡馆，她刚考完一场，很累。',
    boundaries: '不在人多的地方大声说话。',
    openingLine: '嗨……你怎么来了？',
  };
}

const zhTemplate = HARU_CARD_TEMPLATES.zh;

describe('PBL v2 Haru card compiler', () => {
  it('maps scenario character fields onto the Haru card', () => {
    const card = compileHaruCard({
      character: character(),
      learnerRole: '她关系很近的朋友',
      learnerName: '同学',
    });

    expect(card.name).toBe('小敏');
    expect(card.situation).toBe('期末前下午的校园咖啡馆，她刚考完一场，很累。');
    expect(card.openingLine).toBe('嗨……你怎么来了？');
    expect(card.relationship).toBe('她关系很近的朋友');
    expect(card.other_name).toBe('同学');
    // The persona survives weaving-in verbatim as its first paragraph.
    expect(card.persona?.split('\n\n')[0]).toBe('小敏是一个轻声细语的同学，习惯把自己的情绪说小。');
    // Boundaries = the character's own + the platform's never-a-coach rule.
    expect(card.boundaries).toContain('不在人多的地方大声说话。');
    expect(card.boundaries).toContain('不当教练');
    // No source fields exist for these, so they stay unset.
    expect(card.gender).toBeUndefined();
    expect(card.backchannel).toBeUndefined();
  });

  it('omits optional scene fields the scenario does not carry', () => {
    const card = compileHaruCard({ character: character() });

    expect(card.relationship).toBeUndefined();
    expect(card.other_name).toBeUndefined();
    // The never-a-coach rule still lands in boundaries without any
    // character-authored boundaries to merge with.
    expect(card.boundaries).toContain('不当教练');
  });

  it('weaves the third-person narration ban and stays in the persona language', () => {
    const zhCard = compileHaruCard({ character: character(), language: 'en-US' });
    // A Han-carrying persona gets Chinese rules even when the caller passes
    // an English scene language — rules must not mix with the persona.
    expect(zhCard.persona).toContain('第三人称旁白');
    expect(zhCard.persona).toContain('小敏小声说');

    const enCharacter: PBLScenarioCharacter = {
      ...character(),
      persona: 'Min is a soft-spoken classmate who minimizes her feelings.',
    };
    const enCard = compileHaruCard({ character: enCharacter });
    expect(enCard.persona).toContain('first person');
    expect(enCard.persona).toContain('never narrate your own actions in the third person');
  });

  it('weaves the beat objective in as a private motive to act on', () => {
    const card = compileHaruCard({
      character: character(),
      beatObjective: '试探你是否真的在乎她考得怎么样',
    });

    expect(card.persona).toContain('试探你是否真的在乎她考得怎么样');
    expect(card.persona).toContain('用行动表达、不说出口、不评估对方');
    expect(card.persona).toContain('私下动机');
  });

  it('skips the motive line when no beat objective is authored', () => {
    const card = compileHaruCard({ character: character() });

    expect(card.persona).not.toContain('私下动机');
  });

  it('renders fields in card order and skips empty ones', () => {
    const rendered = renderHaruCard({ persona: 'A.', name: 'B' }, zhTemplate);

    expect(rendered).toBe(
      [zhTemplate.lead, zhTemplate.headers.persona, 'A.', zhTemplate.headers.name, 'B'].join('\n'),
    );
  });

  it('renders a full card in HARU_CARD_FIELDS order with enum labels', () => {
    const card: HaruCard = {
      persona: 'p',
      name: 'n',
      gender: 'female',
      backchannel: 'low',
      other_name: 'o',
      relationship: 'r',
      situation: 's',
      boundaries: 'b',
      openingLine: 'ol',
    };
    const lines = renderHaruCard(card, zhTemplate).split('\n');

    expect(lines[0]).toBe(zhTemplate.lead);
    expect(lines.slice(1)).toEqual(
      HARU_CARD_FIELDS.flatMap((field) => [
        zhTemplate.headers[field],
        field === 'gender'
          ? zhTemplate.gender?.female
          : field === 'backchannel'
            ? zhTemplate.backchannel?.low
            : card[field],
      ]),
    );
  });

  it('drops enum values the template does not know', () => {
    const rendered = renderHaruCard({ gender: 'other', backchannel: 'sometimes' }, zhTemplate);

    expect(rendered).toBe(zhTemplate.lead);
  });

  it('reports the overflow instead of truncating a long persona', () => {
    const longCharacter: PBLScenarioCharacter = {
      ...character(),
      persona: '长'.repeat(HARU_SYSTEM_PROMPT_MAX_CHARS),
    };
    const card = compileHaruCard({ character: longCharacter });

    expect(() => buildHaruSessionPayload({ card, template: zhTemplate })).toThrow(
      HaruPromptTooLongError,
    );
    try {
      buildHaruSessionPayload({ card, template: zhTemplate });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(HaruPromptTooLongError);
      const typed = err as HaruPromptTooLongError;
      expect(typed.length).toBeGreaterThan(HARU_SYSTEM_PROMPT_MAX_CHARS);
      expect(typed.maxChars).toBe(HARU_SYSTEM_PROMPT_MAX_CHARS);
    }
  });

  it('shapes the session payload with defaults and clamped guidance', () => {
    const card = compileHaruCard({ character: character() });

    const payload = buildHaruSessionPayload({ card, language: 'zh-CN' });
    expect(payload.system_prompt).toBe(renderHaruCard(card, zhTemplate));
    expect(payload.system_prompt.length).toBeLessThanOrEqual(HARU_SYSTEM_PROMPT_MAX_CHARS);
    expect(payload.guidance_scale).toBe(HARU_DEFAULT_GUIDANCE_SCALE);
    expect(payload).not.toHaveProperty('reference_audio_id');

    const withReference = buildHaruSessionPayload({
      card,
      template: zhTemplate,
      referenceAudioId: 'ref-1',
      guidanceScale: 99,
    });
    expect(withReference.reference_audio_id).toBe('ref-1');
    expect(withReference.guidance_scale).toBe(2);

    expect(
      buildHaruSessionPayload({ card, template: zhTemplate, guidanceScale: -3 }).guidance_scale,
    ).toBe(1);
  });

  it('throws a descriptive error when no template can be resolved', () => {
    const card = compileHaruCard({ character: character() });

    expect(() => buildHaruSessionPayload({ card })).toThrow(/card template/i);
  });
});
