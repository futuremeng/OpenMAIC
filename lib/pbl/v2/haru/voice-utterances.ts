'use client';

/**
 * PBL v2 — live Haru voice utterances meeting the chat timeline.
 *
 * 实时模式(举手)里许洁说的每一段话不再是浮在场景上的字幕条:它以**原有的
 * 消息形态**落进 simulator 线程——和许洁的文字发言同一条线、同一种气泡,
 * 收尾折进复盘的就是含语音段的完整论证会记录。
 *
 * 音频存在浏览器 IndexedDB(不入库:线程要持久化,几 KB 的 Ogg 页不该
 * 跟着 project 走;也不该跟着刷新走):落架时写入本地库,40MB 上限、
 * 超出按最旧逐出;页面加载时整体重建音频架。刷新后消息在、声音也在;
 * 换机器/清站点数据才真的只剩文本——那时文本才是记录。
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

// ---------------------------------------------------------------------------
// Browser-persisted audio store (IndexedDB)
// ---------------------------------------------------------------------------

const utteranceAudio = new Map<string, { audio: Uint8Array; durationMs: number }>();

/** 货架总量上限:40MB。许洁一段 4 分钟发言 ≈ 250KB 量级,够记几百段;
 *  超出按插入序(最旧)逐出,内存与 IndexedDB 同步清。 */
const SHELF_CAP_BYTES = 40 * 1024 * 1024;

// 版本订阅:重建是异步的,组件靠它知道「架里多了能重播的声音」。
let shelfVersion = 0;
const shelfListeners = new Set<() => void>();
function bumpShelf(): void {
  shelfVersion += 1;
  for (const listener of shelfListeners) listener();
}

export function subscribeUtteranceShelf(listener: () => void): () => void {
  shelfListeners.add(listener);
  return () => {
    shelfListeners.delete(listener);
  };
}

export function getUtteranceShelfVersion(): number {
  return shelfVersion;
}

const IDB_NAME = 'openmaic-haru-voice';
const IDB_STORE = 'utterance-audio';

function openShelfDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(IDB_NAME, 1);
    } catch {
      resolve(null);
      return;
    }
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) {
        req.result.createObjectStore(IDB_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
}

interface ShelfRecord {
  id: string;
  audio: Uint8Array;
  durationMs: number;
  at: number;
}

function enforceShelfCap(db: IDBDatabase | null): void {
  let total = 0;
  for (const entry of utteranceAudio.values()) total += entry.audio.byteLength;
  if (total <= SHELF_CAP_BYTES) return;
  // Map 保持插入序:从头逐出直到限内。内存与持久层同步。
  for (const [id, entry] of utteranceAudio) {
    if (total <= SHELF_CAP_BYTES) break;
    utteranceAudio.delete(id);
    total -= entry.audio.byteLength;
    db?.transaction(IDB_STORE, 'readwrite').objectStore(IDB_STORE).delete(id);
  }
  bumpShelf();
}

function persistUtteranceAudio(id: string, audio: Uint8Array, durationMs: number): void {
  void (async () => {
    const db = await openShelfDb();
    if (!db) return;
    const record: ShelfRecord = { id, audio, durationMs, at: Date.now() };
    db.transaction(IDB_STORE, 'readwrite').objectStore(IDB_STORE).put(record);
    db.onversionchange = () => db.close();
    enforceShelfCap(db);
  })();
}

/** 页面加载时把本地库重建进内存货架——音频条与重播在刷新后照旧。
 *  导入即触发;失败(隐私模式/无 IndexedDB)就退回会话级货架。 */
function hydrateUtteranceShelf(): void {
  void (async () => {
    const db = await openShelfDb();
    if (!db) return;
    const records = await new Promise<ShelfRecord[]>((resolve) => {
      const req = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).getAll();
      req.onsuccess = () => resolve((req.result as ShelfRecord[]) ?? []);
      req.onerror = () => resolve([]);
    });
    db.close();
    let added = 0;
    for (const record of records) {
      if (utteranceAudio.has(record.id) || !record.audio?.byteLength) continue;
      utteranceAudio.set(record.id, { audio: record.audio, durationMs: record.durationMs });
      added += 1;
    }
    if (added > 0) {
      enforceShelfCap(null);
      bumpShelf();
    }
  })();
}

/** Shelf one utterance's wire bytes for replay: in-memory shelf for this
 *  page + IndexedDB for the next reload. The cap evicts oldest first. */
export function rememberUtteranceAudio(id: string, audio: Uint8Array, durationMs: number): void {
  if (audio.byteLength === 0) return;
  const wasPresent = utteranceAudio.has(id);
  utteranceAudio.set(id, { audio, durationMs });
  persistUtteranceAudio(id, audio, durationMs);
  if (!wasPresent) bumpShelf();
}

export function hasUtteranceAudio(id: string): boolean {
  return utteranceAudio.has(id);
}

/** 一段已上架发言的音频时长(毫秒);未上架返回 0——音频条据此隐身。 */
export function utteranceDurationMs(id: string): number {
  return utteranceAudio.get(id)?.durationMs ?? 0;
}

/** 枚举货架上的全部语音发言(导出用):id、字节、时长。 */
export function listUtteranceAudio(): Array<{ id: string; audio: Uint8Array; durationMs: number }> {
  return [...utteranceAudio.entries()].map(([id, entry]) => ({ id, ...entry }));
}

/** 批量上架(导入用):写内存货架 + 持久层,完成后广播一次。 */
export function rememberUtteranceAudios(
  entries: Array<{ id: string; audio: Uint8Array; durationMs: number }>,
): void {
  let added = 0;
  for (const entry of entries) {
    if (entry.audio.byteLength === 0) continue;
    if (!utteranceAudio.has(entry.id)) added += 1;
    utteranceAudio.set(entry.id, { audio: entry.audio, durationMs: entry.durationMs });
    persistUtteranceAudio(entry.id, entry.audio, entry.durationMs);
  }
  if (added > 0) bumpShelf();
}

/** Test seam: drop the shelf between sessions. */
export function clearUtteranceAudio(): void {
  utteranceAudio.clear();
}

// 导入即重建(Node 测试里 indexedDB 未定义,hydrate 直接退场)。
hydrateUtteranceShelf();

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
