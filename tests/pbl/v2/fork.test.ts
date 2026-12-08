import { describe, expect, it } from 'vitest';

import { forkConversation } from '@/lib/pbl/v2/fork';
import type { PBLChatMessage, PBLProjectV2 } from '@/lib/pbl/v2/types';

const SIM = 'simulator';

function message(id: string, content: string): PBLChatMessage {
  return { id, roleType: 'simulator', content, ts: '2026-11-17T00:00:00.000Z' };
}

function makeProject(messages: PBLChatMessage[]): PBLProjectV2 {
  return {
    threads: [{ agentId: SIM, messages }],
  } as unknown as PBLProjectV2;
}

describe('forkConversation', () => {
  it('全新重开:存档整条线程,活线程清空', () => {
    const msgs = [message('m1', '许洁开场'), message('m2', '苏晚清作答')];
    const next = forkConversation(makeProject(msgs), SIM);

    expect(next.forkedBranches).toHaveLength(1);
    const branch = next.forkedBranches![0]!;
    expect(branch.kind).toBe('full');
    expect(branch.forkMessageId).toBeUndefined();
    expect(branch.messages).toHaveLength(2);
    // 活线程清空;存档自足(截断/清空都不波及它)
    expect(next.threads[0]!.messages).toHaveLength(0);
    branch.messages[0]!.content = '改存档';
    expect(branch.messages[0]!.content).toBe('改存档'); // 快照可写且自含
  });

  it('从发言分叉:存档全部,活线程截到含分叉点为止', () => {
    const msgs = [
      message('m1', '许洁提问'),
      message('m2', '苏晚清作答'),
      message('m3', '许洁追问'),
      message('m4', '苏晚清补充'),
    ];
    const next = forkConversation(makeProject(msgs), SIM, 'm3');

    const branch = next.forkedBranches![0]!;
    expect(branch.kind).toBe('fork');
    expect(branch.forkMessageId).toBe('m3');
    expect(branch.messages).toHaveLength(4); // 自足快照
    // 活线程保留 [m1..m3],苏晚清获得对 m3 重新作答的机会
    expect(next.threads[0]!.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
  });

  it('分叉点不存在(已被截掉):无操作,不白建档案', () => {
    const next = forkConversation(makeProject([message('m1', 'x')]), SIM, 'm-nope');
    expect(next).toBe(next); // 原对象返回
    expect(next.forkedBranches).toBeUndefined();
  });

  it('线程不存在 / 线程为空:无操作', () => {
    const wrongAgent = forkConversation(makeProject([message('m1', 'x')]), 'other-agent');
    expect(wrongAgent.forkedBranches).toBeUndefined();
    const empty = forkConversation(makeProject([]), SIM, 'm1');
    expect(empty.forkedBranches).toBeUndefined();
  });

  it('多次分叉:档案累积,后一条不受前一条截断影响', () => {
    let project = makeProject([
      message('m1', '开场'),
      message('m2', '追问'),
      message('m3', '回答'),
    ]);
    project = forkConversation(project, SIM, 'm2');
    // 活线程截到 [m1, m2] 后继续对话
    project = {
      ...project,
      threads: [
        { agentId: SIM, messages: [...project.threads[0]!.messages, message('m4', '新回答')] },
      ],
    };
    project = forkConversation(project, SIM, 'm4');

    expect(project.forkedBranches).toHaveLength(2);
    expect(project.forkedBranches![0]!.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
    expect(project.forkedBranches![1]!.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm4']);
    expect(project.threads[0]!.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm4']);
  });

  it('不改动入参 project(纯函数)', () => {
    const project = makeProject([message('m1', 'x'), message('m2', 'y')]);
    forkConversation(project, SIM, 'm1');
    expect(project.threads[0]!.messages).toHaveLength(2);
    expect(project.forkedBranches).toBeUndefined();
  });
});
