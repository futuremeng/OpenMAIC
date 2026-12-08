/**
 * PBL v2 — 许洁生成中的实时文本预览。
 *
 * 语音会话在场景舞台上,草稿气泡在聊天区——两个组件隔着 workspace,
 * 一个 400 字的字符串不值得为此钻两层 prop。模块级单值 + 订阅:
 * 会话 hook 写,聊天 `useSyncExternalStore` 读,以许洁的流式气泡
 * 渲染(和文字模式同款形态)。话轮落地即清——预览是「她在组织
 * 语言」的表演,不是记录;记录由落地的那条消息承担。
 */

let current = '';
const listeners = new Set<() => void>();

export function appendLiveTranscript(text: string): void {
  // 400 字滚动窗:预览只要够读,长转写由落地消息完整承担。
  current = (current + text).slice(-400);
  for (const listener of listeners) listener();
}

export function clearLiveTranscript(): void {
  if (current === '') return;
  current = '';
  for (const listener of listeners) listener();
}

export function getLiveTranscript(): string {
  return current;
}

export function subscribeLiveTranscript(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
