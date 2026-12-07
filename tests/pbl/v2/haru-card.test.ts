import { describe, expect, it } from 'vitest';

import type { PBLScenarioCharacter } from '@/lib/pbl/v2/types';
import { HARU_CARD_TEMPLATES } from '@/lib/pbl/v2/haru/card-templates';
import {
  HARU_CARD_FIELDS,
  HARU_DEFAULT_GUIDANCE_SCALE,
  HARU_SYSTEM_PROMPT_MAX_CHARS,
  HaruPromptTooLongError,
  buildHaruSessionPayload,
  stableVoiceSeed,
  compileHaruCard,
  compileHaruTeacherCard,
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

  it('pins the sampling seed when the stability switch is on', () => {
    const card = compileHaruCard({ character: character() });

    // 默认:自然方差,种子不进 payload
    const natural = buildHaruSessionPayload({ card, template: zhTemplate });
    expect(natural).not.toHaveProperty('seed');

    // 开关打开:课程派生的确定性种子,截断为非负整数
    const stable = buildHaruSessionPayload({
      card,
      template: zhTemplate,
      seed: stableVoiceSeed('char_xcfb599f86012'),
    });
    expect(stable.seed).toBe(stableVoiceSeed('char_xcfb599f86012'));
    expect(stable.seed).toBeGreaterThanOrEqual(0);
    expect(stableVoiceSeed('char_xcfb599f86012')).not.toBe(stableVoiceSeed('char_other'));

    // 非有限数不落 payload
    expect(
      buildHaruSessionPayload({ card, template: zhTemplate, seed: Number.NaN }),
    ).not.toHaveProperty('seed');
  });

  it('throws a descriptive error when no template can be resolved', () => {
    const card = compileHaruCard({ character: character() });

    expect(() => buildHaruSessionPayload({ card })).toThrow(/card template/i);
  });
});

describe('PBL v2 Haru teacher card compiler', () => {
  function instructor() {
    return {
      id: 'role-1',
      name: '许洁',
      description:
        '出版学课程教师：武汉大学出版研究院副院长、智慧出版与数字文化系主任、教授、博导，《出版学基础教程》副主编。',
      systemPrompt: '',
    };
  }

  it('falls back to the description as persona and weaves teaching rules', () => {
    const card = compileHaruTeacherCard({ instructor: instructor() });

    // The description carries the identity while no persona is distilled.
    expect(card.persona?.split('\n\n')[0]).toContain('《出版学基础教程》副主编');
    // Teaching rules follow it: 循循善诱, one question at a time, graph codes.
    expect(card.persona).toContain('循循善诱');
    expect(card.persona).toContain('一次只问一个问题');
    expect(card.persona).toContain('C01-M12-07');
    // The narration ban carries over — Haru voices these words too.
    expect(card.persona).toContain('第一人称');
    // The teacher's boundary is the counterpart rule's mirror: 不代劳.
    expect(card.boundaries).toContain('不代劳');
    expect(card.boundaries).not.toContain('不当教练');
    expect(card.name).toBe('许洁');
    expect(card.relationship).toContain('你的学生');
  });

  it('prefers a distilled systemPrompt over the description', () => {
    const card = compileHaruTeacherCard({
      instructor: { ...instructor(), systemPrompt: '许洁用教材原则带学生把理论站稳。' },
    });

    expect(card.persona?.split('\n\n')[0]).toBe('许洁用教材原则带学生把理论站稳。');
    expect(card.persona).toContain('循循善诱');
  });

  it('weaves learner name, situation and teaching points into the card', () => {
    const card = compileHaruTeacherCard({
      instructor: instructor(),
      learnerName: '苏晚清',
      situation: '论证会前的准备阶段。',
      teachingPoints: ['能解释双效统一(C01-M12-07)'],
    });

    expect(card.other_name).toBe('苏晚清');
    expect(card.relationship).toContain('苏晚清');
    expect(card.situation).toBe('论证会前的准备阶段。');
    expect(card.persona).toContain('- 能解释双效统一(C01-M12-07)');
    // No openingLine exists on the role: the field stays unset.
    expect(card.openingLine).toBeUndefined();
  });

  it('renders the teacher card under the 4000-char cap', () => {
    const card = compileHaruTeacherCard({
      instructor: instructor(),
      learnerName: '苏晚清',
      teachingPoints: ['能区分本质与非本质属性(C01-M12-01)'],
    });

    const payload = buildHaruSessionPayload({ card, template: zhTemplate });

    expect(payload.system_prompt.length).toBeLessThanOrEqual(HARU_SYSTEM_PROMPT_MAX_CHARS);
    expect(payload.system_prompt).toContain('许洁');
    expect(payload.guidance_scale).toBe(HARU_DEFAULT_GUIDANCE_SCALE);
  });
});
