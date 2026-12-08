'use client';

/**
 * PBL v2 — live Haru voice utterances meeting the chat timeline.
 *
 * 实时模式(举手)里许洁说的每一段话不再是浮在场景上的字幕条:它以**原有的
 * 消息形态**落进 simulator 线程——和许洁的文字发言同一条线、同一种气泡,
 * 收尾折进复盘的就是含语音段的完整论证会记录。
 *
 * 音频本身不入库(线程要持久化,几 KB 的 Ogg 页不该跟着 project 走):
 * 页面持有期间可按消息重播,刷新后消息仍在、声音不再——文本才是记录。
 *
 * 三个接缝:
 *  - `rememberUtteranceAudio` / `playUtterance`: 会话级音频仓 + 独立播放器
 *  - `appendVoiceUtterances`: 纯函数,把捕获的话轮折进 simulator 线程
 *  - `capturedUtteranceId`: 消息 id 与音频仓 id 的绑定处
 */

import { HaruOggDemuxer } from './ogg';
import type { PBLProjectV2 } from '../types';
import { PBL_SIMULATOR_AGENT_ID } from '../operations/kernel/progress';
import { trimmedPBLText } from '../readers';

/** A captured utterance as the chat timeline sees it: text plus the id its
 *  audio is shelved under. */
export interface CapturedUtterance {
  id: string;
  text: string;
  audio: Uint8Array;
  /** 这段发言的音频时长(毫秒),音频条的进度轴;文本发言为 0。 */
  durationMs: number;
}

// ---------------------------------------------------------------------------
// Session-scoped audio store
// ---------------------------------------------------------------------------

const utteranceAudio = new Map<string, { audio: Uint8Array; durationMs: number }>();

/** Shelf one utterance's wire bytes for replay. The page holds them; a
 *  reload drops the shelf but keeps the message. */
export function rememberUtteranceAudio(id: string, audio: Uint8Array, durationMs: number): void {
  if (audio.byteLength > 0) utteranceAudio.set(id, { audio, durationMs });
}

export function hasUtteranceAudio(id: string): boolean {
  return utteranceAudio.has(id);
}

/** 一段已上架发言的音频时长(毫秒);未上架返回 0——音频条据此隐身。 */
export function utteranceDurationMs(id: string): number {
  return utteranceAudio.get(id)?.durationMs ?? 0;
}

/** Test seam: drop the shelf between sessions. */
export function clearUtteranceAudio(): void {
  utteranceAudio.clear();
}

// ---------------------------------------------------------------------------
// Standalone replay
// ---------------------------------------------------------------------------

let replayContext: AudioContext | null = null;

/** The stream's first two packets are OpusHead / OpusTags: metadata, not
 *  audio. Match on the packet's magic prefix, the way RFC 7845 readers do. */
function isOpusHeaderPacket(packet: Uint8Array): boolean {
  const head =
    packet.length >= 8 &&
    packet[0] === 0x4f &&
    packet[1] === 0x70 &&
    packet[2] === 0x75 &&
    packet[3] === 0x73;
  return head && (packet[4] === 0x48 /* H */ || packet[4] === 0x54) /* T */;
}

/** Replay a shelved utterance on its own: a fresh context, demuxer and
 *  decoder over the verbatim wire bytes. Works with no live session — 举手
 *  放下来之后,历史里的许洁仍然可以重播。 */
export function playUtterance(id: string): void {
  const audio = utteranceAudio.get(id)?.audio;
  if (!audio || audio.byteLength === 0) return;
  try {
    if (!replayContext) {
      replayContext = new AudioContext({ sampleRate: 48000 });
    }
    const context = replayContext;
    void context.resume();
    const demuxer = new HaruOggDemuxer();
    const decoder = new AudioDecoder({
      output: (decoded) => playDecodedChunk(context, decoded),
      error: () => decoder.close(),
    });
    decoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 });
    for (const packet of demuxer.feed(audio)) {
      if (isOpusHeaderPacket(packet)) continue;
      decoder.decode(
        new EncodedAudioChunk({ type: 'key', timestamp: performance.now(), data: packet }),
      );
    }
    decoder
      .flush()
      .then(() => decoder.close())
      .catch(() => decoder.close());
  } catch {
    /* a replay that cannot start simply does not sound */
  }
}

let nextPlayTime = 0;

function playDecodedChunk(context: AudioContext, audio: AudioData): void {
  try {
    const frames = audio.numberOfFrames;
    const buffer = context.createBuffer(1, frames, audio.sampleRate);
    const channel = buffer.getChannelData(0);
    if (audio.numberOfChannels === 1 && audio.format === 'f32-planar') {
      audio.copyTo(channel, { planeIndex: 0, format: 'f32-planar' });
    } else {
      const interleaved = new Float32Array(frames);
      audio.copyTo(interleaved, {
        format: 'f32',
        planeIndex: 0,
        frameCount: frames,
        frameOffset: 0,
      });
      channel.set(interleaved);
    }
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const when = Math.max(nextPlayTime, context.currentTime);
    source.start(when);
    nextPlayTime = when + buffer.duration;
    audio.close();
  } catch {
    audio.close();
  }
}

// ---------------------------------------------------------------------------
// Thread append
// ---------------------------------------------------------------------------

/** Fold captured utterances into the simulator thread as ordinary messages:
 *  许洁 in-character, in the chat timeline, indistinguishable in form from
 *  her typed lines — the `voiceUtteranceId` only unlocks the replay button.
 *  Pure: returns a new project, or the same one when there is no scenario
 *  thread to receive it. */
export function appendVoiceUtterances(
  project: PBLProjectV2,
  captured: CapturedUtterance[],
): PBLProjectV2 {
  if (captured.length === 0) return project;
  const character = project.scenario?.characters?.[0];
  if (!character) return project;
  let appended = false;
  const threads = project.threads.map((thread) => {
    if (thread.agentId !== PBL_SIMULATOR_AGENT_ID) return thread;
    appended = true;
    return {
      ...thread,
      messages: [
        ...thread.messages,
        ...captured.map((utterance) => ({
          id: capturedUtteranceId(),
          agentId: PBL_SIMULATOR_AGENT_ID,
          roleType: 'simulator' as const,
          characterId: character.id,
          content: utterance.text,
          ts: new Date().toISOString(),
          voiceUtteranceId: utterance.id,
        })),
      ],
    };
  });
  if (!appended) return project;
  return { ...project, threads };
}

/** 实时对话的学员一侧:苏晚清闭合的话轮以普通 `user` 消息落进同一条
 *  simulator 线程——同一时间线、同一种气泡。`content` 是 ASR 原文(与
 *  录音一致,含语气词);书面整理版异步到达后由
 *  `polishLearnerMessage` 补上。消息 id 就是话轮 id:整理结果按 id
 *  找回这条消息。 */

/** 空转写不成条:ASR 没听到话的发言不进时间线——它的音频
 *  也没回放价值(纯呼吸声)。过滤在折条处做,话轮本身照常被
 *  地板规则闭合——只是不上架。 */
export function speakableUtterances(
  captured: ReadonlyArray<CapturedUtterance>,
): CapturedUtterance[] {
  return captured.filter((u) => trimmedPBLText(u.text) !== '');
}

export function appendLearnerUtterances(
  project: PBLProjectV2,
  captured: CapturedUtterance[],
): PBLProjectV2 {
  if (captured.length === 0) return project;
  let appended = false;
  const threads = project.threads.map((thread) => {
    if (thread.agentId !== PBL_SIMULATOR_AGENT_ID) return thread;
    appended = true;
    return {
      ...thread,
      messages: [
        ...thread.messages,
        ...captured.map((utterance) => ({
          id: utterance.id,
          agentId: PBL_SIMULATOR_AGENT_ID,
          roleType: 'user' as const,
          content: utterance.text,
          ts: new Date().toISOString(),
          voiceUtteranceId: utterance.id,
        })),
      ],
    };
  });
  if (!appended) return project;
  return { ...project, threads };
}

/** 书面整理版到位:按话轮 id 找到那条学员消息,补上 `polishedContent`。
 *  纯函数:找不到(id 不在,或已整理过)就返回原 project。 */
export function polishLearnerMessage(
  project: PBLProjectV2,
  utteranceId: string,
  polished: string,
): PBLProjectV2 {
  const text = polished.trim();
  if (!text) return project;
  let touched = false;
  const threads = project.threads.map((thread) => {
    const messages = thread.messages.map((message) => {
      if (message.id !== utteranceId || message.polishedContent) return message;
      touched = true;
      return { ...message, polishedContent: text };
    });
    return touched ? { ...thread, messages } : thread;
  });
  if (!touched) return project;
  return { ...project, threads };
}

/** A new utterance id: the audio shelf keys on it; the message id stays the
 *  kernel's own so the timeline never sees a foreign shape. */
export function capturedUtteranceId(): string {
  return 'utt_' + Date.now().toString(16) + Math.random().toString(16).slice(2, 6);
}
