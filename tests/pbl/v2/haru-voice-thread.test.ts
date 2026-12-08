/**
 * PBL v2 — live voice utterances meeting the chat timeline.
 *
 * 实时模式的落线契约:许洁在举手会话里说的每一段话以**原有消息形态**进
 * simulator 线程(和文字发言同款气泡),音频架在页内仓里按 utterance id
 * 重播;线程和场景缺失时安全空转,不产生野消息。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { resetLiveStores } from '@/lib/pbl/v2/haru/live-transcript-store';

import { speakableUtterances } from '@/lib/pbl/v2/haru/voice-utterances';

import type { PBLProjectV2 } from '@/lib/pbl/v2/types';
import { PBL_SIMULATOR_AGENT_ID } from '@/lib/pbl/v2/operations/kernel/progress';
import {
  appendVoiceUtterances,
  clearUtteranceAudio,
  hasUtteranceAudio,
  rememberUtteranceAudio,
  type CapturedUtterance,
} from '@/lib/pbl/v2/haru/voice-utterances';

function projectFixture(overrides: Partial<PBLProjectV2> = {}): PBLProjectV2 {
  return {
    threads: [
      { agentId: PBL_SIMULATOR_AGENT_ID, messages: [] },
      { agentId: 'role_instructor', messages: [] },
    ],
    scenario: {
      characters: [{ id: 'char_xujie', name: '许洁', persona: '许洁' }],
    },
    ...overrides,
  } as unknown as PBLProjectV2;
}

function utterance(id: string, text: string): CapturedUtterance {
  return { id, text, audio: Uint8Array.from([1, 2, 3]), durationMs: 300 };
}

afterEach(() => clearUtteranceAudio());

describe('appendVoiceUtterances', () => {
  it('lands captured utterances in the simulator thread as ordinary in-character lines', () => {
    const project = projectFixture();
    const next = appendVoiceUtterances(project, [utterance('u1', '这本传记好在哪?')]);

    const sim = next.threads.find((t) => t.agentId === PBL_SIMULATOR_AGENT_ID);
    expect(sim!.messages).toHaveLength(1);
    const message = sim!.messages[0]!;
    expect(message).toMatchObject({
      agentId: PBL_SIMULATOR_AGENT_ID,
      roleType: 'simulator',
      characterId: 'char_xujie',
      content: '这本传记好在哪?',
      voiceUtteranceId: 'u1',
    });
    expect(message.id).toBeTruthy();
    expect(message.ts).toBeTruthy();

    // The instructor thread is untouched and the original project is not
    // mutated (append is pure).
    const instructor = next.threads.find((t) => t.agentId === 'role_instructor');
    expect(instructor!.messages).toHaveLength(0);
    expect(
      project.threads.find((t) => t.agentId === PBL_SIMULATOR_AGENT_ID)!.messages,
    ).toHaveLength(0);
  });

  it('no-ops without a scenario character or without the simulator thread', () => {
    const noCharacter = projectFixture({ scenario: {} as never });
    expect(appendVoiceUtterances(noCharacter, [utterance('u1', 'x')])).toBe(noCharacter);

    const noSim = projectFixture();
    noSim.threads = noSim.threads.filter((t) => t.agentId !== PBL_SIMULATOR_AGENT_ID);
    expect(appendVoiceUtterances(noSim, [utterance('u1', 'x')])).toBe(noSim);

    // An empty capture list is the same reference back.
    const project = projectFixture();
    expect(appendVoiceUtterances(project, [])).toBe(project);
  });
});

describe('utterance audio shelf', () => {
  it('shelves non-empty audio, skips empties, and clears on demand', () => {
    rememberUtteranceAudio('u1', Uint8Array.from([9]), 900);
    rememberUtteranceAudio('u2', new Uint8Array(), 0);
    expect(hasUtteranceAudio('u1')).toBe(true);
    expect(hasUtteranceAudio('u2')).toBe(false);
    clearUtteranceAudio();
    expect(hasUtteranceAudio('u1')).toBe(false);
  });
});

describe('speakable utterance filter', () => {
  it('drops empty and whitespace-only transcriptions', () => {
    const utterances = [
      { id: 'a', text: '我这本书是精神文化产品', audio: new Uint8Array(), durationMs: 4000 },
      { id: 'b', text: '', audio: new Uint8Array(), durationMs: 2000 },
      { id: 'c', text: '   ', audio: new Uint8Array(), durationMs: 1000 },
    ];
    expect(speakableUtterances(utterances).map((u) => u.id)).toEqual(['a']);
  });

  it('keeps a 嗯-only utterance — 原文即记录,只是不送整理', () => {
    const utterances = [{ id: 'a', text: '嗯', audio: new Uint8Array(), durationMs: 800 }];
    expect(speakableUtterances(utterances).map((u) => u.id)).toEqual(['a']);
  });
});
