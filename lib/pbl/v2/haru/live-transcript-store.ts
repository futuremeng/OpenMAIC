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

// 默认模式从 localStorage 懒初始化:首访时读一次,之后 store 就是
// 本次会话的真值。提词条的临时切换只改 store 不落盘——设置弹窗里
// 的 radio 才是默认设置(writeRehearsalMode 才写 localStorage)。
const MODE_KEY = 'openmaic.pbl.rehearsalMode';
const mode = {
  value: 'off' as RehearsalMode,
  listeners: new Set<() => void>(),
  initialized: false,
};

function ensureModeInit(): void {
  if (mode.initialized) return;
  mode.initialized = true;
  try {
    const stored = window.localStorage.getItem(MODE_KEY);
    if (stored === 'off' || stored === 'cue' || stored === 'script') {
      mode.value = stored;
    }
  } catch {
    /* 隐私模式读不进:本次会话从 off 开始 */
  }
}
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

/** 设置弹窗的路径:写 localStorage(默认) + 广播 store。 */
export function setRehearsalModeBroadcast(next: RehearsalMode): void {
  if (mode.value === next) return;
  mode.value = next;
  notify('mode');
}

/** 提词条的路径:只改本次会话的激活模式,不落盘——设置里的
 *  默认设置保持不变,下次刷新/重启回到默认。 */
export function setRehearsalModeActive(next: RehearsalMode): void {
  if (mode.value === next) return;
  mode.value = next;
  notify('mode');
}

export function getRehearsalModeBroadcast(): RehearsalMode {
  ensureModeInit();
  return mode.value;
}

export function subscribeRehearsalMode(listener: () => void): () => void {
  ensureModeInit();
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
  mode.initialized = true; // 不让 localStorage 在测试里复活默认
  prompter.value = null;
  notify('transcript');
  notify('mode');
  notify('prompter');
}
