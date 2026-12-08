/**
 * PBL v2 — 对话分叉(线程分叉)。
 *
 * 分叉语义,一条统一规则:
 *
 *  - **从发言 k 分叉**:存档整条线程的自足快照;活线程截到「含 k 在内」
 *    (messages[0..k])。k 之后的对话全部作废,但记录还在档案里——
 *    苏晚清获得对 k 重新作答的机会,许洁的下一条回应也随之分岔。
 *  - **全新重开**:存档整条线程;活线程清空。开场白由聊天区既有的
 *    自动开场机制重新生成。
 *
 * 存档是**自足快照**(含分叉点之前的完整历史),不做前缀共享——
 * 数据量是文本 + 语音元数据,复制的成本远低于「读档要沿链回溯」的
 * 复杂度;之后无论活线程怎么截,档案都不会被后续操作污染。
 *
 * 分叉动的是对话线程;提交、评估、里程碑进度不在分叉范围——
 * 那部分要清零走既有的「重置学习进度」。
 */

import type { PBLChatMessage, PBLProjectV2 } from './types';

export interface PBLForkedBranch {
  id: string;
  /** 'full' = 全新重开(整条线程存档);'fork' = 从发言分叉。 */
  kind: 'full' | 'fork';
  /** 分叉点消息 id;kind === 'full' 时无。 */
  forkMessageId?: string;
  /** 存档时刻的自足消息快照。 */
  messages: PBLChatMessage[];
  /** ISO timestamp,展示用。 */
  createdAt: string;
}

function mintBranchId(): string {
  return 'branch_' + Date.now().toString(16) + Math.random().toString(16).slice(2, 8);
}

/** 找出分叉点消息在活线程里的下标;找不到(已被截掉/不存在)返回 -1。 */
function indexOfMessage(messages: readonly PBLChatMessage[], messageId: string): number {
  return messages.findIndex((m) => m.id === messageId);
}

/**
 * 分叉:把 `agentId` 线程存档为一条分支,然后按规则截断活线程。
 * 返回新的 project(不改动入参)。线程不存在或分叉点找不到时原样返回。
 */
export function forkConversation(
  project: PBLProjectV2,
  agentId: string,
  forkMessageId?: string,
): PBLProjectV2 {
  const threadIndex = project.threads.findIndex((t) => t.agentId === agentId);
  if (threadIndex < 0) return project;
  const thread = project.threads[threadIndex]!;
  const source = thread.messages ?? [];
  if (source.length === 0) return project;

  let keepThroughIndex = -1; // 截断后保留 [0..keepThroughIndex]
  if (forkMessageId) {
    const forkIndex = indexOfMessage(source, forkMessageId);
    if (forkIndex < 0) return project; // 分叉点不在了:无操作,不白建档案
    keepThroughIndex = forkIndex; // 含分叉点本身
  }

  const branch: PBLForkedBranch = {
    id: mintBranchId(),
    kind: forkMessageId ? 'fork' : 'full',
    forkMessageId,
    // 自足快照:深拷贝,和活线程从此再无瓜葛。
    messages: structuredClone(source),
    createdAt: new Date().toISOString(),
  };

  const next = structuredClone(project);
  const nextThread = next.threads.find((t) => t.agentId === agentId)!;
  nextThread.messages = source.slice(0, keepThroughIndex + 1);
  next.forkedBranches = [...(next.forkedBranches ?? []), branch];
  return next;
}
