import { describe, expect, it } from 'vitest';

import {
  encodeWav16,
  LEARNER_ASR_SAMPLE_RATE,
  resampleLinear,
} from '@/lib/pbl/v2/asr/server-learner-asr';

describe('resampleLinear', () => {
  it('24k → 16k 按 3/2 比率插值;长度对得上', () => {
    const input = new Float32Array(300);
    for (let i = 0; i < input.length; i += 1) input[i] = Math.sin(i / 5);
    const out = resampleLinear(input, 24000, 16000);
    expect(out.length).toBe(200);
    // 恒信号重采样后仍是恒信号
    const flat = new Float32Array(300).fill(0.5);
    expect(resampleLinear(flat, 24000, 16000).every((v) => Math.abs(v - 0.5) < 1e-6)).toBe(true);
  });

  it('同比率直通;空输入不炸', () => {
    const input = new Float32Array([1, 2, 3]);
    expect(resampleLinear(input, 16000, 16000)).toBe(input);
    expect(resampleLinear(new Float32Array(0), 24000, 16000).length).toBe(0);
  });
});

describe('encodeWav16', () => {
  it('WAV 头对:RIFF/PCM/16-bit/mono/16 kHz', () => {
    const samples = new Float32Array(160).fill(0);
    samples[0] = 0.5;
    samples[1] = -0.5;
    const wav = encodeWav16(samples, LEARNER_ASR_SAMPLE_RATE);
    expect(wav.length).toBe(44 + 320);
    const ascii = (offset: number, len: number): string =>
      String.fromCharCode(...wav.subarray(offset, offset + len));
    expect(ascii(0, 4)).toBe('RIFF');
    expect(ascii(8, 4)).toBe('WAVE');
    expect(ascii(12, 4)).toBe('fmt ');
    expect(ascii(36, 4)).toBe('data');
    const view = new DataView(wav.buffer);
    expect(view.getUint32(4, true)).toBe(36 + 320); // RIFF size
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint16(34, true)).toBe(16); // bits
    expect(view.getInt16(44, true)).toBe(Math.round(0.5 * 0x7fff));
    expect(view.getInt16(46, true)).toBe(Math.round(-0.5 * 0x8000));
  });

  it('越界样本夹到 [-1, 1]', () => {
    const wav = encodeWav16(new Float32Array([2, -2]), 16000);
    const view = new DataView(wav.buffer);
    expect(view.getInt16(44, true)).toBe(0x7fff);
    expect(view.getInt16(46, true)).toBe(-0x8000);
  });
});
