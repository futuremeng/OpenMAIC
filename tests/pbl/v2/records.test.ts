import { describe, expect, it } from 'vitest';

import {
  buildRecordFiles,
  RECORD_FORMAT_VERSION,
  renderProgressMarkdown,
  renderSubmissionsMarkdown,
  renderThreadMarkdown,
  type RecordAudioEntry,
} from '@/lib/pbl/v2/records';
import { PBL_SIMULATOR_AGENT_ID } from '@/lib/pbl/v2/operations/kernel/progress';
import type { PBLLearnerState } from '@/lib/pbl/v2/runtime/learner-state';
import type { PBLChatMessage, PBLProjectV2 } from '@/lib/pbl/v2/types';

function makeProject(): PBLProjectV2 {
  return {
    scenario: {
      setting: '《出版学基础教程》选题论证会',
      learnerRole: '苏晚清——社里干了十五年的资深责编。',
      characters: [{ id: 'xu-jie', name: '许洁' } as never],
    },
    threads: [{ agentId: PBL_SIMULATOR_AGENT_ID, messages: [] }],
  } as unknown as PBLProjectV2;
}

function makeLearnerState(overrides: Partial<PBLLearnerState> = {}): PBLLearnerState {
  return {
    uiPhase: 'workspace',
    status: 'active',
    milestones: [],
    submissions: [],
    evaluations: [],
    threads: [],
    engagementEvents: [],
    ...overrides,
  };
}

function voiceMessage(id: string, voiceUtteranceId?: string): PBLChatMessage {
  return {
    id,
    roleType: 'simulator',
    characterId: 'xu-jie',
    content: `消息 ${id}`,
    ts: '2026-12-07T11:54:43.673Z',
    ...(voiceUtteranceId ? { voiceUtteranceId } : {}),
  } as PBLChatMessage;
}

describe('renderThreadMarkdown', () => {
  it('语音发言带 🎙 与时长;无音频的发言不带标记', () => {
    const state = makeLearnerState({
      threads: [
        {
          agentId: PBL_SIMULATOR_AGENT_ID,
          messages: [voiceMessage('m1', 'u1'), voiceMessage('m2')],
        },
      ],
    });
    const md = renderThreadMarkdown(makeProject(), state, new Map([['u1', 25_400]]));
    expect(md).toContain('🎙 0:25');
    expect(md).toContain('许洁');
    const unvoicedLines = md.split('\n').filter((l) => l.startsWith('**') && !l.includes('🎙'));
    expect(unvoicedLines.some((l) => l.includes('m2') || l.includes('许洁'))).toBe(true);
    expect(md).not.toContain('🎙 0:00');
  });

  it('存档归档进记录:分叉/全新重开的消息带语音标记', () => {
    const project = {
      ...makeProject(),
      forkedBranches: [
        {
          id: 'br1',
          kind: 'fork',
          forkMessageId: 'm1',
          createdAt: '2026-12-07T12:00:00Z',
          messages: [voiceMessage('b-m1', 'u1')],
        },
      ],
    } as unknown as PBLProjectV2;
    const md = renderThreadMarkdown(
      project,
      makeLearnerState(),
      new Map([['u1', 5_000]]),
    );
    expect(md).toContain('## 存档(1 份)');
    expect(md).toContain('从「m1」分叉');
    expect(md).toContain('🎙 0:05');
  });

  it('instructor 消息在单角色情景里显示角色名(许洁线程的真实形态)', () => {
    const state = makeLearnerState({
      threads: [
        {
          agentId: 'role_xf4d50b41c29f',
          messages: [
            {
              id: 'i1',
              roleType: 'instructor',
              content: '许洁开场',
              ts: '2026-12-07T11:53:00Z',
            } as never,
          ],
        },
      ],
    });
    const md = renderThreadMarkdown(makeProject(), state, new Map());
    expect(md).toContain('## 线程 许洁');
    expect(md).toContain('许洁**');
    expect(md).not.toContain('role_xf4d50b41c29f');
  });

  it('学员消息有 🟣 标记,旁白归旁白', () => {
    const state = makeLearnerState({
      threads: [
        {
          agentId: PBL_SIMULATOR_AGENT_ID,
          messages: [
            voiceMessage('m1'),
            {
              id: 'u-m1',
              roleType: 'user',
              content: '我作答',
              ts: '2026-12-07T12:00:00Z',
            } as never,
            {
              id: 's-m1',
              roleType: 'system',
              content: '旁白',
              ts: '2026-12-07T12:01:00Z',
            } as never,
          ],
        },
      ],
    });
    const md = renderThreadMarkdown(makeProject(), state, new Map());
    expect(md).toContain('苏晚清 🟣');
    expect(md).toContain('旁白');
  });
});

describe('renderSubmissionsMarkdown', () => {
  it('提交产出配上同任务的点评原文', () => {
    const state = makeLearnerState({
      submissions: [
        {
          id: 'sub1',
          kind: 'text',
          content: '三要素作答',
          createdAt: '2026-12-07T11:54:43.673Z',
          microtaskId: 'mt1',
          milestoneId: 'ms1',
        },
      ],
      evaluations: [
        {
          id: 'e1',
          kind: 'task',
          createdAt: '2026-12-07T12:00:00Z',
          microtaskId: 'mt1',
          feedback: '结构完整',
          strengths: ['要素齐全'],
          improvements: ['可加实例'],
          score: 85,
        },
      ],
    });
    const md = renderSubmissionsMarkdown(state);
    expect(md).toContain('三要素作答');
    expect(md).toContain('许洁点评');
    expect(md).toContain('结构完整');
    expect(md).toContain('- 要素齐全');
    expect(md).toContain('- 可加实例');
    expect(md).toContain('**评分** 85');
  });

  it('无提交时给出占位', () => {
    expect(renderSubmissionsMarkdown(makeLearnerState())).toContain('〔无提交〕');
  });
});

describe('renderProgressMarkdown', () => {
  it('渲染里程碑状态与任务状态', () => {
    const state = makeLearnerState({
      milestones: [
        {
          id: 'ms1',
          status: 'completed',
          microtasks: [{ id: 'mt1', status: 'completed' }],
        },
      ],
    });
    const md = renderProgressMarkdown(state);
    expect(md).toContain('ms1');
    expect(md).toContain('complete');
    expect(md).toContain('mt1');
  });
});

describe('buildRecordFiles', () => {
  it('组装五件套 + 音频文件;manifest 计数与音频 id 对得上', () => {
    const audio: RecordAudioEntry[] = [
      { id: 'u1', audio: new Uint8Array([1, 2, 3]), durationMs: 25_400 },
      { id: 'u2', audio: new Uint8Array([4]), durationMs: 5_000 },
    ];
    const state = makeLearnerState({
      threads: [{ agentId: PBL_SIMULATOR_AGENT_ID, messages: [voiceMessage('m1', 'u1')] }],
      submissions: [
        {
          id: 'sub1',
          kind: 'text',
          content: 'x',
          createdAt: '2026-12-07T11:54:43.673Z',
          microtaskId: 'mt1',
          milestoneId: 'ms1',
        },
      ],
    });
    const files = buildRecordFiles({
      courseSlug: 'shuangxiao-topic-review',
      exportedAt: '2026-12-07T13:54:43.673Z',
      project: makeProject(),
      learnerState: state,
      audio,
    });
    const paths = files.map((f) => f.path);
    expect(paths).toContain('manifest.json');
    expect(paths).toContain('learner-state.json');
    expect(paths).toContain('thread.md');
    expect(paths).toContain('submissions.md');
    expect(paths).toContain('progress.md');
    expect(paths).toContain('audio/u1.ogg');
    expect(paths).toContain('audio/u2.ogg');

    const manifest = JSON.parse(files.find((f) => f.path === 'manifest.json')!.text!);
    expect(manifest.formatVersion).toBe(RECORD_FORMAT_VERSION);
    expect(manifest.counts.messages).toBe(1);
    expect(manifest.counts.submissions).toBe(1);
    expect(manifest.counts.audioClips).toBe(2);
    expect(manifest.audioIds.sort()).toEqual(['u1', 'u2']);

    const bytes = files.find((f) => f.path === 'audio/u1.ogg')!.bytes!;
    expect(bytes).toEqual(new Uint8Array([1, 2, 3]));
  });
});
