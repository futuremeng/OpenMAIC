/**
 * PBL v2 — 学习记录导出包(records)。
 *
 * 一份记录 = 一个自足目录:文本记录(md) + 学习状态(json) + 音频(ogg)。
 * 不进 git(OpenMAICData 的 .gitignore 收 `records/`),但支持导入导出——
 * 换机器、备份、给别人看示范答辩都靠它。
 *
 * 纯函数:`buildRecordFiles` 只组装字节,不碰数据库也不碰磁盘;
 * 路由(`app/api/pbl/v2/records`)负责 pg 取料与落盘。
 *
 * 目录形态:
 *   records/<时间戳>/
 *     manifest.json      索引:格式版本、计数、音频 id 清单
 *     learner-state.json PBLLearnerState 全量(线程/提交/评估/里程碑)
 *     thread.md          可读对话记录(谁说的、时间、语音标记)
 *     submissions.md     提交产出 + 许洁点评原文
 *     progress.md        里程碑与任务进度
 *     audio/<id>.ogg     语音发言原始字节(与音频架同 id)
 */

import type { PBLLearnerState } from './runtime/learner-state';
import type { PBLChatMessage, PBLProjectV2 } from './types';
import { PBL_SIMULATOR_AGENT_ID } from './operations/kernel/progress';

export const RECORD_FORMAT_VERSION = 1;

export interface RecordAudioEntry {
  id: string;
  audio: Uint8Array;
  durationMs: number;
}

export interface BuildRecordArgs {
  courseSlug: string;
  /** ISO timestamp — 目录名的原料。 */
  exportedAt: string;
  /** 设计骨架 + 已合并的学习状态(`applyLearnerState` 之后)。 */
  project: PBLProjectV2;
  learnerState: PBLLearnerState;
  /** 本页音频架里、与记录消息对得上的语音发言。 */
  audio: RecordAudioEntry[];
}

export interface RecordFile {
  /** 相对记录目录的路径(`audio/<id>.ogg` 形态)。 */
  path: string;
  text?: string;
  bytes?: Uint8Array;
}

export interface RecordManifest {
  formatVersion: typeof RECORD_FORMAT_VERSION;
  courseSlug: string;
  exportedAt: string;
  counts: {
    threads: number;
    messages: number;
    submissions: number;
    evaluations: number;
    milestones: number;
    audioClips: number;
  };
  audioIds: string[];
}

function formatDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** 学员名从 `learnerRole` 导语里提(「苏晚清——社里干了…」);提不到就「学员」。 */
function learnerName(project: PBLProjectV2): string {
  const role = project.scenario?.learnerRole ?? '';
  const match = /^([^—，,：:、\s]{2,6})/.exec(role);
  return match?.[1] ?? '学员';
}

function messageSpeaker(
  project: PBLProjectV2,
  threadAgentId: string,
  message: PBLChatMessage,
): string {
  const characters = project.scenario?.characters;
  if (message.roleType === 'simulator') {
    // 与页面同一解析:characterId 命中优先,未命中退到第一位角色
    // (单角色情景里这就是那个人)。
    const character = characters?.find((c) => c.id === message.characterId) ?? characters?.[0];
    if (character?.name) return character.name;
  }
  if (message.roleType === 'instructor') {
    // 情景课里许洁的线程挂 instructor 角色、消息无 characterId;页面靠
    // agentName prop 显示角色名。单角色情景里同名解析;普通课程无
    // characters,落到下方的线程代理 id / 「讲师」。
    const only = characters?.length === 1 ? characters[0] : undefined;
    if (only?.name) return only.name;
  }
  if (message.roleType === 'user') return learnerName(project);
  if (message.roleType === 'system') return '旁白';
  if (threadAgentId === PBL_SIMULATOR_AGENT_ID) return '许洁';
  return threadAgentId;
}

/** 存档(分叉/全新重开)归档:学习记录的一部分——那 379 条里就有语音发言。 */
function renderForkedBranches(
  project: PBLProjectV2,
  audioDurations: Map<string, number>,
  lines: string[],
): void {
  const branches = project.forkedBranches ?? [];
  if (branches.length === 0) return;
  lines.push(`## 存档(${branches.length} 份)`, '');
  for (const branch of branches) {
    const label =
      branch.kind === 'full'
        ? '全新重开存档'
        : `从「${branch.forkMessageId ?? '?'}」分叉`;
    lines.push(`### ${branch.createdAt} · ${label}(${branch.messages.length} 条)`, '');
    for (const message of branch.messages) {
      const speaker = messageSpeaker(project, branch.id, message);
      const voiceMs = message.voiceUtteranceId
        ? audioDurations.get(message.voiceUtteranceId)
        : undefined;
      const voice = voiceMs !== undefined ? ` 🎙 ${formatDuration(voiceMs)}` : '';
      const userMark = message.roleType === 'user' ? ' 🟣' : '';
      lines.push(`**${message.ts}${voice} ${speaker}${userMark}**`);
      lines.push('', message.content.replace(/\n/g, '\n> ') || '〔空〕', '');
    }
  }
}

/** 对话记录:逐条渲染线程。语音发言带 `🎙 时长` 标记。 */
export function renderThreadMarkdown(
  project: PBLProjectV2,
  learnerState: PBLLearnerState,
  audioDurations: Map<string, number>,
): string {
  const lines: string[] = ['# 对话记录', ''];
  if (project.scenario?.setting) lines.push(`> ${project.scenario.setting}`, '');
  for (const thread of learnerState.threads) {
    const first = thread.messages[0] as PBLChatMessage | undefined;
    const title = first ? messageSpeaker(project, thread.agentId, first) : thread.agentId;
    lines.push(`## 线程 ${title}(${thread.messages.length} 条)`, '');
    for (const message of thread.messages) {
      const speaker = messageSpeaker(project, thread.agentId, message);
      const voiceMs = message.voiceUtteranceId
        ? audioDurations.get(message.voiceUtteranceId)
        : undefined;
      const voice = voiceMs !== undefined ? ` 🎙 ${formatDuration(voiceMs)}` : '';
      const polished = message.polishedContent
        ? `  \n  〔整理版〕${message.polishedContent.replace(/\n/g, '\n  ')}`
        : '';
      const userMark = message.roleType === 'user' ? ' 🟣' : '';
      lines.push(`**${message.ts}${voice} ${speaker}${userMark}**`);
      lines.push('', message.content.replace(/\n/g, '\n> ') || '〔空〕', polished);
      lines.push('');
    }
  }
  renderForkedBranches(project, audioDurations, lines);
  return lines.join('\n');
}

/** 提交产出 + 点评原文。 */
export function renderSubmissionsMarkdown(learnerState: PBLLearnerState): string {
  const lines: string[] = ['# 提交产出', ''];
  if (learnerState.submissions.length === 0) lines.push('〔无提交〕', '');
  for (const submission of learnerState.submissions) {
    lines.push(`## ${submission.createdAt}`, '');
    lines.push(
      `> 任务 \`${submission.microtaskId ?? '?'}\` · 里程碑 \`${submission.milestoneId ?? '?'}\``,
    );
    lines.push('', submission.content, '');
    const evaluation = learnerState.evaluations.find(
      (e) => e.microtaskId === submission.microtaskId && e.kind === 'task',
    );
    if (evaluation) {
      lines.push('### 许洁点评', '');
      lines.push(evaluation.feedback, '');
      if (evaluation.strengths.length > 0) {
        lines.push('**亮点**', '', ...evaluation.strengths.map((s) => `- ${s}`), '');
      }
      if (evaluation.improvements.length > 0) {
        lines.push('**可改进**', '', ...evaluation.improvements.map((s) => `- ${s}`), '');
      }
      if (typeof evaluation.score === 'number') {
        lines.push(`**评分** ${evaluation.score}`, '');
      }
    }
  }
  return lines.join('\n');
}

/** 里程碑与任务进度。 */
export function renderProgressMarkdown(learnerState: PBLLearnerState): string {
  const lines: string[] = ['# 学习进度', ''];
  lines.push(`状态:${learnerState.status} · 阶段:${learnerState.uiPhase}`, '');
  const milestones = learnerState.milestones;
  if (milestones.length === 0) {
    lines.push('〔无里程碑记录〕', '');
    return lines.join('\n');
  }
  for (const milestone of milestones) {
    lines.push(`## 里程碑 ${milestone.id}(${milestone.status})`, '');
    for (const microtask of milestone.microtasks) {
      lines.push(`- 任务 \`${microtask.id}\` · ${microtask.status}`, '');
    }
    lines.push('');
  }
  return lines.join('\n');
}

/** 组装一份记录目录的全部文件。纯函数——路由负责落盘。 */
export function buildRecordFiles(args: BuildRecordArgs): RecordFile[] {
  const audioDurations = new Map(args.audio.map((entry) => [entry.id, entry.durationMs]));
  const manifest: RecordManifest = {
    formatVersion: RECORD_FORMAT_VERSION,
    courseSlug: args.courseSlug,
    exportedAt: args.exportedAt,
    counts: {
      threads: args.learnerState.threads.length,
      messages: args.learnerState.threads.reduce((sum, t) => sum + t.messages.length, 0),
      submissions: args.learnerState.submissions.length,
      evaluations: args.learnerState.evaluations.length,
      milestones: args.learnerState.milestones.length,
      audioClips: args.audio.length,
    },
    audioIds: [...audioDurations.keys()],
  };
  const files: RecordFile[] = [
    { path: 'manifest.json', text: JSON.stringify(manifest, null, 2) },
    { path: 'learner-state.json', text: JSON.stringify(args.learnerState, null, 2) },
    {
      path: 'thread.md',
      text: renderThreadMarkdown(args.project, args.learnerState, audioDurations),
    },
    {
      path: 'submissions.md',
      text: renderSubmissionsMarkdown(args.learnerState),
    },
    { path: 'progress.md', text: renderProgressMarkdown(args.learnerState) },
  ];
  for (const entry of args.audio) {
    files.push({ path: `audio/${entry.id}.ogg`, bytes: entry.audio });
  }
  return files;
}
