import { describe, expect, it } from 'vitest';
import { resetLiveStores } from '@/lib/pbl/v2/haru/live-transcript-store';

import {
  REHEARSAL_MODE_EVENT,
  REHEARSAL_MODE_KEY,
  readRehearsalMode,
  splitCueLines,
  writeRehearsalMode,
  type RehearsalMode,
} from '@/lib/pbl/v2/haru/use-rehearsal-prompter';

/** jsdom-less stub: the hook's storage helpers touch `window.localStorage`
 *  and `window.dispatchEvent` directly. */
function stubWindow(): { dispatched: string[] } {
  const store = new Map<string, string>();
  const dispatched: string[] = [];
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    },
    dispatchEvent: (event: Event) => {
      dispatched.push(event.type);
      return true;
    },
  };
  return { dispatched };
}

describe('rehearsal prompter mode', () => {
  it('defaults to off when unset or garbage', () => {
    stubWindow();
    expect(readRehearsalMode()).toBe('off');
    writeRehearsalMode('nonsense' as RehearsalMode);
    expect(readRehearsalMode()).toBe('off');
  });

  it('round-trips all three settings and broadcasts the event', () => {
    const { dispatched } = stubWindow();
    for (const mode of ['cue', 'script', 'off'] as const) {
      writeRehearsalMode(mode);
      expect(readRehearsalMode()).toBe(mode);
    }
    expect(dispatched).toEqual([REHEARSAL_MODE_EVENT, REHEARSAL_MODE_EVENT, REHEARSAL_MODE_EVENT]);
    expect(window.localStorage.getItem(REHEARSAL_MODE_KEY)).toBe('off');
  });

  it('splits model output into at most 3 clean cue lines', () => {
    expect(
      splitCueLines('- 定性:精神文化产品\n1. 教材第一章 > 文化属性\n• 实务数据支撑\n额外第四行'),
    ).toEqual(['定性:精神文化产品', '教材第一章 > 文化属性', '实务数据支撑']);
  });

  it('drops empty and bullet-only lines', () => {
    expect(splitCueLines('\n- \n\n  \n定性先行\n')).toEqual(['定性先行']);
    expect(splitCueLines('')).toEqual([]);
  });
});
