/**
 * PBL v2 — 语音对练的共享实时状态。
 *
 * 三条流共享一份模块级单值 + 订阅,绕开 workspace → agent-tabs → chat 的
 * 两层 prop 钻透:
 *
 * 1. **许洁生成中的逐段文本**(`transcript`):语音会话在场景舞台写,
 *    聊天区以许洁的流式气泡渲染——和文字模式同款形态。话轮落地即清,
 *    记录由落地的那条消息承担,预览只是「她在组织语言」的表演。
 * 2. **排练模式**(`mode`):设置弹窗写 localStorage 后广播;输入框上方
 *    的提词条监听同步。三个状态:off / cue / script。
 * 3. **提词器产出**(`prompter`):场景舞台的 useRehearsalPrompter 每生成
 *    一批就写进来;输入框上方的提词条读出来渲染。生成中 / 失败 / 暂缺
 *    都显示在这里,不阻塞答辩——提词器是扶手,不是拐杖。
 *
 * 三个流都用 `useSyncExternalStore` 读:聊天区的草稿气泡、输入框上方的
 * 提词条、场景舞台的提词器面板都是同一份真值的消费者。
 */

import type { RehearsalMode, RehearsalPrompterState } from './use-rehearsal-prompter';

const transcript = { value: '', listeners: new Set<() => void>() };
const mode = { value: 'off' as RehearsalMode, listeners: new Set<() => void>() };
const prompter = {
  value: null as RehearsalPrompterState | null,
  listeners: new Set<() => void>(),
};

function notify<K extends 'transcript' | 'mode' | 'prompter'>(key: K): void {
  const bucket = key === 'transcript' ? transcript : key === 'mode' ? mode : prompter;
  for (const listener of bucket.listeners) listener();
}

// --- transcript ---

export function appendLiveTranscript(text: string): void {
  // 400 字滚动窗:预览只要够读,长转写由落地消息完整承担。
  transcript.value = (transcript.value + text).slice(-400);
  notify('transcript');
}

export function clearLiveTranscript(): void {
  if (transcript.value === '') return;
  transcript.value = '';
  notify('transcript');
}

export function getLiveTranscript(): string {
  return transcript.value;
}

export function subscribeLiveTranscript(listener: () => void): () => void {
  transcript.listeners.add(listener);
  return () => {
    transcript.listeners.delete(listener);
  };
}

// --- mode ---

export function setRehearsalModeBroadcast(next: RehearsalMode): void {
  if (mode.value === next) return;
  mode.value = next;
  notify('mode');
}

export function getRehearsalModeBroadcast(): RehearsalMode {
  return mode.value;
}

export function subscribeRehearsalMode(listener: () => void): () => void {
  mode.listeners.add(listener);
  return () => {
    mode.listeners.delete(listener);
  };
}

// --- prompter state ---

export function setPrompterState(next: RehearsalPrompterState | null): void {
  prompter.value = next;
  notify('prompter');
}

export function getPrompterState(): RehearsalPrompterState | null {
  return prompter.value;
}

export function subscribePrompterState(listener: () => void): () => void {
  prompter.listeners.add(listener);
  return () => {
    prompter.listeners.delete(listener);
  };
}
/** 测试隔离:重置所有模块级单值。 */
export function resetLiveStores(): void {
  transcript.value = '';
  mode.value = 'off';
  prompter.value = null;
  notify('transcript');
  notify('mode');
  notify('prompter');
}
