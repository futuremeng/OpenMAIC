'use client';

/**
 * PBL v2 — 学员发言的服务端转写(130 网关 asr-zh)。
 *
 * 浏览器 Web Speech 仍是话轮计时的鼓手(2.5 s 空档闭合、零延迟),但**成条
 * 的文本**优先走 130 的 `asr-zh`:同一把嗓子,中文识别质量与服务器侧可控性
 * 都不是浏览器内置识别能比的。Web Speech 原文降级为兜底——服务端转写挂了,
 * 记录照落,只是字是识别流直出的。
 *
 * 格式契约:asr-zh 只吃 16 kHz 单声道 PCM16 WAV(盒子无 ffmpeg)。学员缓存
 * 的是 Ogg/Opus 线上字节——这里解回 PCM、24 kHz 重采样到 16 kHz、编 WAV,
 * 再 POST `/api/transcription`(asr 槽)。
 */

import { HaruOggDemuxer } from '../haru/ogg';

/** 130 的 asr-zh 原生读这个格式;上行采集是 24 kHz。 */
export const LEARNER_ASR_SAMPLE_RATE = 16000;
const CAPTURE_SAMPLE_RATE = 24000;

/** 线性插值重采样:24 k → 16 k 的比率是 3/2,每个输出样本取输入 1.5 处。 */
export function resampleLinear(
  input: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (fromRate === toRate || input.length === 0) return input;
  const ratio = fromRate / toRate;
  const outLength = Math.floor(input.length / ratio);
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const frac = pos - left;
    const a = input[Math.min(left, input.length - 1)] ?? 0;
    const b = input[Math.min(left + 1, input.length - 1)] ?? 0;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/** PCM16 单声道 WAV 编码(asr-zh 的原生读入格式)。 */
export function encodeWav16(samples: Float32Array, sampleRate: number): Uint8Array {
  const dataBytes = samples.length * 2;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  const ascii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  ascii(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(44 + i * 2, Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff), true);
  }
  return out;
}

function isOpusHeaderPacket(packet: Uint8Array): boolean {
  if (packet.length < 8) return false;
  return (
    packet[0] === 0x4f &&
    packet[1] === 0x50 &&
    packet[2] === 0x75 &&
    packet[3] === 0x73 &&
    (packet[4] === 0x48 || packet[4] === 0x54)
  );
}

/** Ogg/Opus 线上字节 → 24 kHz 浮点 PCM。需要 WebCodecs;不可用返回 null。 */
export async function decodeOggToPcm(
  ogg: Uint8Array,
): Promise<{ samples: Float32Array; sampleRate: number } | null> {
  if (typeof AudioDecoder === 'undefined') return null;
  const packets: Uint8Array[] = [];
  const demuxer = new HaruOggDemuxer();
  packets.push(...demuxer.feed(ogg));

  const chunks: Float32Array[] = [];
  let sampleRate = 0;
  let decoderError: Error | null = null;
  const decoder = new AudioDecoder({
    output: (frame) => {
      const frames = frame.numberOfFrames;
      const interleaved = new Float32Array(frames);
      if (frame.sampleRate) sampleRate = frame.sampleRate;
      try {
        frame.copyTo(interleaved, {
          format: 'f32',
          planeIndex: 0,
          frameCount: frames,
          frameOffset: 0,
        });
        chunks.push(interleaved);
      } catch {
        decoderError = new Error('copyTo failed');
      }
      frame.close();
    },
    error: (error) => {
      decoderError = error;
    },
  });
  decoder.configure({ codec: 'opus', sampleRate: CAPTURE_SAMPLE_RATE, numberOfChannels: 1 });
  try {
    for (const packet of packets) {
      if (isOpusHeaderPacket(packet)) continue;
      decoder.decode(
        new EncodedAudioChunk({ type: 'key', timestamp: 0, data: packet as BufferSource }),
      );
    }
    await decoder.flush();
  } catch {
    decoder.close();
    return null;
  }
  decoder.close();
  if (decoderError || chunks.length === 0) return null;
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const samples = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    samples.set(chunk, offset);
    offset += chunk.length;
  }
  return { samples, sampleRate: sampleRate || CAPTURE_SAMPLE_RATE };
}

/** 学员话轮的 Ogg 字节 → 16 kHz WAV(asr-zh 的原生读入)。 */
export function utteranceOggTo16kWav(ogg: Uint8Array): Promise<Uint8Array | null> {
  return (async () => {
    const decoded = await decodeOggToPcm(ogg);
    if (!decoded) return null;
    const resampled = resampleLinear(decoded.samples, decoded.sampleRate, LEARNER_ASR_SAMPLE_RATE);
    return encodeWav16(resampled, LEARNER_ASR_SAMPLE_RATE);
  })();
}

/**
 * 一段学员发言的服务端转写;失败(网络/格式/槽没配)返回 null,调用方
 * 降级到 Web Speech 原文——记录不因转写通路缺位而停。
 */
export async function transcribeLearnerUtterance(ogg: Uint8Array): Promise<string | null> {
  try {
    const wav = await utteranceOggTo16kWav(ogg);
    if (!wav) return null;
    const form = new FormData();
    form.set('audio', new File([wav as BlobPart], 'utterance.wav', { type: 'audio/wav' }));
    form.set('language', 'zh');
    const res = await fetch('/api/transcription', { method: 'POST', body: form });
    const body = (await res.json().catch(() => null)) as {
      success?: boolean;
      text?: string;
    } | null;
    const text = body?.success && typeof body.text === 'string' ? body.text.trim() : '';
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}
