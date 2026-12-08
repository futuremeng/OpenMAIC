import { describe, expect, it } from 'vitest';
import { resetLiveStores } from '@/lib/pbl/v2/haru/live-transcript-store';

import {
  HARU_INPUT_DEVICE_KEY,
  readInputDeviceId,
  readOutputDeviceId,
  writeInputDeviceId,
  writeOutputDeviceId,
} from '@/lib/pbl/v2/haru/use-haru-voice';

/** jsdom-less stub for the localStorage-backed device preferences. */
function stubWindow(): void {
  const store = new Map<string, string>();
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    },
  };
}

describe('PBL v2 Haru audio device preferences', () => {
  it('defaults to the system device when unset or empty', () => {
    stubWindow();
    expect(readInputDeviceId()).toBeUndefined();
    expect(readOutputDeviceId()).toBeUndefined();
    window.localStorage.setItem(HARU_INPUT_DEVICE_KEY, '');
    expect(readInputDeviceId()).toBeUndefined();
  });

  it('round-trips a chosen PD200W-style input and its output', () => {
    stubWindow();
    writeInputDeviceId('pd200w-input');
    writeOutputDeviceId('monitor-headphones');
    expect(readInputDeviceId()).toBe('pd200w-input');
    expect(readOutputDeviceId()).toBe('monitor-headphones');
  });

  it('an empty choice removes the key — back to system default', () => {
    stubWindow();
    writeInputDeviceId('pd200w-input');
    writeInputDeviceId(undefined);
    expect(readInputDeviceId()).toBeUndefined();
    expect(window.localStorage.getItem(HARU_INPUT_DEVICE_KEY)).toBeNull();
    expect(window.localStorage.getItem('openmaic.haru.outputDeviceId')).toBeNull();
  });
});
