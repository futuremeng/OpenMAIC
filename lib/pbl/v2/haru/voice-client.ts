/**
 * PBL v2 — Haru duplex voice client (browser side).
 *
 * One live conversation with a scenario character over Haru's WebSocket:
 * the browser's microphone, encoded and muxed on the way out, and the
 * model's voice and transcript decoded and played on the way back. This is
 * the piece `createHaruVoiceSession` (server.ts) sets up — it hands back a
 * `chatUrl`, and this module is what connects to it.
 *
 * Transport shape (mirrors `haru/server.py`'s `_converse` and the live
 * tests' helper): binary messages, one leading kind byte — 0x00 handshake,
 * 0x01 Ogg/Opus audio, 0x02 UTF-8 transcript text, 0x06 ping. The uplink
 * waits for the server's handshake before a single mic frame leaves, so the
 * opening line always starts first; after that both directions run full
 * duplex. Audio is Ogg-framed Opus: `./ogg` provides the framing seam,
 * WebCodecs the codec.
 *
 * Frame sizes: uplink encodes 20 ms packets (960 samples at 24 kHz — a
 * WebCodecs-legal Opus duration), because Haru's server stream-decodes the
 * uplink and pops its own 133 ms conversation frames from the sample
 * stream; it never asked senders for 133 ms packets. Downlink packets are
 * Haru's own (40 ms at 48 kHz granules) and are played as they decode.
 *
 * Playback runs on its own 48 kHz context while capture runs on 24 kHz:
 * the decoder outputs 48 kHz (Opus's native rate) and a 24 kHz playback
 * context would resample every frame. AEC comes from the mic constraints
 * (`echoCancellation`), not from context coherence.
 */

import { createLogger } from '@/lib/logger';

import { HaruOggDemuxer, HaruOggMuxer, GRANULES_PER_20MS } from './ogg';

const log = createLogger('PBL v2 Haru Voice Client');

/** Haru's socket message kinds (`haru/server.py`). */
export const HARU_WS_KIND_HANDSHAKE = 0x00;
export const HARU_WS_KIND_AUDIO = 0x01;
export const HARU_WS_KIND_TEXT = 0x02;
export const HARU_WS_KIND_PING = 0x06;

/** Uplink geometry: 20 ms of mono 16-bit PCM at 24 kHz. */
export const HARU_CAPTURE_SAMPLE_RATE = 24000;
export const HARU_FRAME_SAMPLES = 960;

/** Model frames arrive in 133 ms bursts at 48 kHz granules; playback holds
 *  this much buffered audio before starting, so a jittery decode gap does
 *  not chop the voice. 0.8 s ≈ 6 frames is the measured figure from Haru's
 *  desktop client (`haru_client.py`'s PLAYOUT_PREBUFFER_FRAMES) against this
 *  same server: the output rate is pinned to ~1.0x, so the buffer is the
 *  only absorber of step spikes (worst ~200 ms) plus Wi-Fi jitter. Unlike
 *  the callback-based desktop playout, buffer scheduling needs no
 *  underrun-hold: a late packet simply starts when it lands. */
const PLAYOUT_BUFFER_SECONDS = 0.8;
/** Turn boundary — the floor changing hands. 许洁 is the moderator: she
 *  pauses to let 苏晚清 think, and 苏晚清's answer interrupts her speech,
 *  so a bare time gap splits at exactly the wrong moments. The primary
 *  signal is therefore 苏晚清's actual voice: sustained mic energy closes
 *  许洁's utterance the moment the learner takes the floor. The text gap
 *  is the fallback for when 苏晚清 speaks off-mic or the echo canceller
 *  swallows her; 6 s is past any self-prompting pause 许洁 makes alone. */
const TURN_GAP_MS = 6000;
/** 苏晚清 must hold speech-level energy this long to count as taking the
 *  floor — a cough or a chair creak resets the run instead. */
const FLOOR_TAKE_MS = 800;
/** 许洁 must have been silent this long before 苏晚清's energy counts: her
 *  own voice leaking past the echo canceller must not trigger the learner
 *  taking the floor mid-sentence. */
const FLOOR_TAKE_DELAY_MS = 1000;
/** 许洁's own ending: her text silent this long while downlink frames keep
 *  arriving means she finished her piece — the message leaves now instead
 *  of waiting for an interruption that may never come. A moderator's
 *  self-prompting breath runs 1-2 s; 4.5 s past her last word she has
 *  yielded the floor. */
const CLOSE_AFTER_TEXT_MS = 4500;
/** A turn's leading audio (a frame's audio rides ahead of its first text
 *  delta) buffers only within this window of the previous close — 苏晚清's
 *  long answers must not pile listening silence into 许洁's next replay. */
const LEADING_AUDIO_WINDOW_MS = 1500;
/** 学员侧音频缓存的尾巴:苏晚清说完后继续缓存到这个时长再停——尾音、
 *  呼吸都在里头;许洁接话后的回声泄漏被同一扇1.5 s 门挡在缓存外。 */
const LEARNER_AUDIO_TAIL_MS = 1500;
/** 学员侧一段缓存的字节上限(约 80 秒 Opus):超长答辩截断而不是吃掉
 *  整个页面的内存——重播到截断处为止。 */
const LEARNER_AUDIO_CAP_BYTES = 250_000;
/** Rough speech level on a desk mic: speech sits well above it, room
 *  noise below. Paired with the sustained-run rule, no calibration needed. */
const SPEECH_RMS = 0.05;
/** After `stop()`, keep the connection alive this long past the last
 *  transcript delta so the model can finish its sentence. */
const DRAIN_QUIET_SECONDS = 6;

export type HaruVoiceState = 'idle' | 'connecting' | 'listening' | 'draining' | 'closed' | 'error';

export interface HaruVoiceClientOptions {
  /** The `chatUrl` from `POST /api/pbl/v2/haru/session`. */
  chatUrl: string;
  /** 输入设备(麦克风)选择:`getUserMedia` 的 ideal 约束;
   *  省略 = 系统默认。用户在设置里选 PD200W 这类去噪麦时走这里。 */
  inputDeviceId?: string;
  /** 输出设备(扬声器)选择:`AudioContext` 的 sinkId;省略 = 系统默认。 */
  outputDeviceId?: string;
  onStateChange?: (state: HaruVoiceState) => void;
  /** Model transcript deltas, one socket text message each. */
  onTranscript?: (text: string) => void;
  /** A finished model turn: its transcript text plus every downlink audio
   *  packet that arrived while it was being spoken, so the UI can offer a
   *  replay of exactly that utterance. The server sends a turn's audio
   *  before its text, so the packets accumulate until the text closes it. */
  onUtterance?: (utterance: HaruUtterance) => void;
  onError?: (message: string) => void;
}

/** One model turn, buffered for replay: the wire's Ogg pages verbatim
 *  (already-decodable on their own, header packets included) plus the
 *  turn's transcript. Empty `audio` means the turn arrived text-only. */
export interface HaruUtterance {
  text: string;
  audio: Uint8Array;
  /** 这段发言的音频时长(毫秒)——音频条的进度轴。按帧数算:下行一帧
   *  3200 样本 @ 24 kHz = 133.3 ms。 */
  durationMs: number;
}

export interface HaruVoiceClient {
  /** Acquire the mic, connect, and start the duplex session. Resolves when
   *  the server's handshake arrived (the opening line follows on its own). */
  start(): Promise<void>;
  /** Stop capturing, keep draining until the model goes quiet, then close. */
  stop(): Promise<void>;
  /** Play one buffered utterance's audio again, queued behind anything the
   *  live session is still playing. No-op for a text-only utterance. */
  replay(audio: Uint8Array): void;
  /** 苏晚清自上次拉取以来累积的上行音频(Ogg 线上字节)。学员话轮由 ASR
   *  闭合时拉走一次:有她的话就有她的声音,和许洁侧重播对称。空手时
   *  返回 null——文本仍是记录,声音只是附件。 */
  takeLearnerUtteranceAudio(): { audio: Uint8Array; durationMs: number } | null;
  state(): HaruVoiceState;
}

function bytesToBase64Preview(bytes: Uint8Array, length = 4): string {
  return Array.from(bytes.subarray(0, length))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ');
}

export function createHaruVoiceClient(options: HaruVoiceClientOptions): HaruVoiceClient {
  let socket: WebSocket | null = null;
  let captureContext: AudioContext | null = null;
  let playbackContext: AudioContext | null = null;
  let workletNodes: AudioWorkletNode[] = [];
  let source: MediaStreamAudioSourceNode | null = null;
  let stream: MediaStream | null = null;
  let encoder: AudioEncoder | null = null;
  let decoder: AudioDecoder | null = null;
  let muxer: HaruOggMuxer | null = null;
  const demuxer = new HaruOggDemuxer();

  let currentState: HaruVoiceState = 'idle';
  let handshakeDone = false;
  let stopped = false;
  let startPromise: Promise<void> | null = null;
  let stopPromise: Promise<void> | null = null;

  /** Downlink audio packets accumulated for the caption segment being
   *  spoken. Haru streams text as per-frame deltas, not turns: a segment
   *  closes on sentence-ending punctuation, and `onUtterance` then receives
   *  the joined text plus exactly the packets spoken while it was being
   *  said — a replay re-voices that whole segment. */
  let pendingUtteranceAudio: Uint8Array[] = [];
  let pendingUtteranceText = '';
  // -1 = this turn has not spoken yet (its leading audio may buffer); any
  // other value is a performance.now() timestamp. 0 would collide with a
  // clock that genuinely reads 0.
  let lastUtteranceTextAt = -1;
  // When the previous utterance left: 苏晚清's answers must not pile their
  // listening silence into 许洁's next turn's leading-audio window.
  let utteranceClosedAt: number | null = null;

  function closeUtterance() {
    utteranceClosedAt = performance.now();
    if (!pendingUtteranceText) {
      pendingUtteranceAudio = [];
      return;
    }
    const total = pendingUtteranceAudio.reduce((sum, part) => sum + part.byteLength, 0);
    const audio = new Uint8Array(total);
    let offset = 0;
    for (const part of pendingUtteranceAudio) {
      audio.set(part, offset);
      offset += part.byteLength;
    }
    // 下行一帧 3200 样本 @ 24 kHz = 133.3 ms;音频条的进度轴按帧数算。
    const durationMs = Math.round(pendingUtteranceAudio.length * 133.333);
    options.onUtterance?.({ text: pendingUtteranceText, audio, durationMs });
    pendingUtteranceAudio = [];
    pendingUtteranceText = '';
    lastUtteranceTextAt = -1;
  }

  /** Mic frames buffered until the handshake arrives — the server sends it
   *  immediately on connect, so the buffer is milliseconds, never seconds. */
  let preHandshakeFrames: Float32Array[] = [];
  /** 480-sample accumulation between encoder inputs (capture delivers in
   *  4096-sample processor blocks). */
  let pendingPcm = new Float32Array(0);
  let nextPlayTime = 0;
  let playStarted = false;
  let lastTranscriptAt = 0;
  let drainTimer: ReturnType<typeof setInterval> | null = null;

  function setState(next: HaruVoiceState) {
    if (currentState === next) return;
    currentState = next;
    options.onStateChange?.(next);
  }

  // -------------------------------------------------------------------------
  // Uplink: mic → 20 ms frames → WebCodecs Opus → Ogg pages → socket
  // -------------------------------------------------------------------------

  function ensureEncoder() {
    if (encoder) return;
    muxer = new HaruOggMuxer(undefined, GRANULES_PER_20MS);
    encoder = new AudioEncoder({
      output: (chunk) => {
        const packet = new Uint8Array(chunk.byteLength);
        chunk.copyTo(packet);
        const pages = muxer!.page(packet);
        for (const page of pages) {
          const message = new Uint8Array(1 + page.length);
          message[0] = HARU_WS_KIND_AUDIO;
          message.set(page, 1);
          if (socket?.readyState === WebSocket.OPEN) socket.send(message);
          // 同一份线上字节存下来就是学员侧重播素材——苏晚清开口过且
          // 静默未超尾巴时长才缓存:许洁 40 分钟独白的麦克风回声不会
          // 混进她的答辩录音。
          if (
            learnerEverSpoke &&
            learnerQuietMs < LEARNER_AUDIO_TAIL_MS &&
            learnerAudioBytes < LEARNER_AUDIO_CAP_BYTES
          ) {
            pendingLearnerAudio.push(page.slice());
            learnerAudioBytes += page.byteLength;
          }
        }
      },
      error: (error) => fail(`Opus encoder: ${error.message}`),
    });
    encoder.configure({
      codec: 'opus',
      sampleRate: HARU_CAPTURE_SAMPLE_RATE,
      numberOfChannels: 1,
    });
  }

  function encodeSamples(samples: Float32Array) {
    ensureEncoder();
    // A fresh copy: AudioData wants a Float32Array over a plain ArrayBuffer,
    // and subarray views carry the wider buffer type.
    const pcm = new Float32Array(samples.length);
    pcm.set(samples);
    const data = new AudioData({
      format: 'f32-planar',
      sampleRate: HARU_CAPTURE_SAMPLE_RATE,
      numberOfFrames: pcm.length,
      numberOfChannels: 1,
      timestamp: Math.round((performance.now() * HARU_CAPTURE_SAMPLE_RATE) / 1000),
      data: pcm,
    });
    encoder!.encode(data);
    data.close();
  }

  /** 苏晚清's sustained-energy run so far; any quiet chunk resets it. */
  let floorTakeRunMs = 0;

  /** 学员侧音频缓存:她开口过的证据 + 距最后一次语音级能量多久 + 已缓存
   *  的线上字节。ASR 闭合话轮时 take 一次清空;会话 stop 时清空。 */
  let pendingLearnerAudio: Uint8Array[] = [];
  let learnerAudioBytes = 0;
  let learnerEverSpoke = false;
  let learnerQuietMs = 0;

  function pumpMicrophone(chunk: Float32Array) {
    if (stopped) return;
    // 话轮信号在上行链路里:苏晚清开口 = 地板易主。持续 800 ms 的语音级
    // 能量(中间断一下不累计)把许洁那段话关掉——主持人停下来的那一刻,
    // 屏上那段就是一个完整的发言。她自己说话时的回声泄漏被
    // FLOOR_TAKE_DELAY_MS 门挡住:她还在说,不算易主。
    let energy = 0;
    for (let i = 0; i < chunk.length; i += 1) energy += chunk[i]! * chunk[i]!;
    const rms = Math.sqrt(energy / Math.max(1, chunk.length));
    const chunkMs = (chunk.length / HARU_CAPTURE_SAMPLE_RATE) * 1000;
    const loud = rms >= SPEECH_RMS;
    floorTakeRunMs = loud ? floorTakeRunMs + chunkMs : 0;
    if (loud) {
      learnerEverSpoke = true;
      learnerQuietMs = 0;
    } else if (learnerEverSpoke) {
      learnerQuietMs += chunkMs;
    }
    if (
      pendingUtteranceText &&
      lastUtteranceTextAt >= 0 &&
      performance.now() - lastUtteranceTextAt >= FLOOR_TAKE_DELAY_MS &&
      floorTakeRunMs >= FLOOR_TAKE_MS
    ) {
      floorTakeRunMs = 0;
      closeUtterance();
    }
    const merged = new Float32Array(pendingPcm.length + chunk.length);
    merged.set(pendingPcm, 0);
    merged.set(chunk, pendingPcm.length);
    let offset = 0;
    while (merged.length - offset >= HARU_FRAME_SAMPLES) {
      const frame = merged.subarray(offset, offset + HARU_FRAME_SAMPLES);
      if (!handshakeDone) {
        preHandshakeFrames.push(frame.slice());
      } else {
        encodeSamples(frame);
      }
      offset += HARU_FRAME_SAMPLES;
    }
    pendingPcm = merged.subarray(offset).slice();
  }

  function flushPreHandshake() {
    for (const frame of preHandshakeFrames) encodeSamples(frame);
    preHandshakeFrames = [];
  }

  // -------------------------------------------------------------------------
  // Downlink: socket → Ogg demux → WebCodecs decode → scheduled playback
  // -------------------------------------------------------------------------

  function ensurePlaybackContext() {
    if (playbackContext) return playbackContext;
    // 选定的输出设备经 sinkId 交给 AudioContext(Chromium 扩展,不在
    // lib.dom 的 AudioContextOptions 里);设备不在/不支持时逐档退回
    // (去 sinkId → 裸构造),永不因选错设备哑掉。
    const attempts: Array<AudioContextOptions & { sinkId?: string }> = [];
    if (options.outputDeviceId) {
      attempts.push({ sampleRate: 48000, sinkId: options.outputDeviceId });
    }
    attempts.push({ sampleRate: 48000 });
    for (const opts of attempts) {
      try {
        playbackContext = new AudioContext(opts);
        return playbackContext;
      } catch {
        /* 下一档 */
      }
    }
    playbackContext = new AudioContext();
    return playbackContext;
  }

  function ensureDecoder() {
    if (decoder) return;
    decoder = new AudioDecoder({
      output: (audio) => playDecoded(audio),
      error: (error) => log.warn(`Opus decoder: ${error.message}`),
    });
    decoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 });
  }

  function playDecoded(audio: AudioData) {
    const context = ensurePlaybackContext();
    const frames = audio.numberOfFrames;
    const buffer = context.createBuffer(1, frames, audio.sampleRate);
    const channel = buffer.getChannelData(0);
    if (audio.numberOfChannels === 1 && audio.format === 'f32-planar') {
      audio.copyTo(channel, { planeIndex: 0, format: 'f32-planar' });
    } else {
      // Interleaved copy: lib.dom requires the options form, and a mono
      // interleaved 'f32' copy is the layout `channel` expects.
      const interleaved = new Float32Array(frames);
      audio.copyTo(interleaved, {
        format: 'f32',
        planeIndex: 0,
        frameCount: frames,
        frameOffset: 0,
      });
      channel.set(interleaved);
    }
    if (!playStarted) {
      nextPlayTime = context.currentTime + PLAYOUT_BUFFER_SECONDS;
      playStarted = true;
    }
    const sourceNode = context.createBufferSource();
    sourceNode.buffer = buffer;
    sourceNode.connect(context.destination);
    const when = Math.max(nextPlayTime, context.currentTime);
    sourceNode.start(when);
    nextPlayTime = when + buffer.duration;
    audio.close();
  }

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

  function feedAudio(payload: Uint8Array) {
    ensureDecoder();
    for (const packet of demuxer.feed(payload)) {
      if (isOpusHeaderPacket(packet)) continue;
      decoder!.decode(
        new EncodedAudioChunk({ type: 'key', timestamp: performance.now(), data: packet }),
      );
    }
  }

  /** Replay a buffered utterance: a fresh demuxer + decoder over the same wire
   *  bytes, scheduled on the live playback context behind whatever is still
   *  playing (`playDecoded` queues on `nextPlayTime`). The utterance's packets
   *  are the verbatim wire pages, so no re-muxing is needed — the header
   *  packets are simply skipped again. */
  function replayUtteranceAudio(audio: Uint8Array, context: AudioContext) {
    if (audio.byteLength === 0) return;
    void context.resume();
    const replayDemuxer = new HaruOggDemuxer();
    const replayDecoder = new AudioDecoder({
      output: (decoded) => playDecoded(decoded),
      error: (error) => log.warn(`Opus replay decoder: ${error.message}`),
    });
    replayDecoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 });
    try {
      for (const packet of replayDemuxer.feed(audio)) {
        if (isOpusHeaderPacket(packet)) continue;
        replayDecoder.decode(
          new EncodedAudioChunk({ type: 'key', timestamp: performance.now(), data: packet }),
        );
      }
      void replayDecoder
        .flush()
        .then(() => replayDecoder.close())
        .catch(() => replayDecoder.close());
    } catch {
      replayDecoder.close();
    }
  }

  // -------------------------------------------------------------------------
  // Socket lifecycle
  // -------------------------------------------------------------------------

  function fail(message: string) {
    log.error(message);
    setState('error');
    options.onError?.(message);
  }

  function handleSocketMessage(event: MessageEvent) {
    const data = event.data;
    const bytes =
      data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data as ArrayBufferLike);
    if (bytes.length === 0) return;
    const kind = bytes[0]!;
    const payload = bytes.subarray(1);
    switch (kind) {
      case HARU_WS_KIND_HANDSHAKE:
        if (!handshakeDone) {
          handshakeDone = true;
          setState('listening');
          flushPreHandshake();
          if (!startSettled) {
            startSettled = true;
            startResolve?.();
          }
        } else {
          // A second handshake: the server ended the conversation (its own
          // closing marker per the live tests' drain loop).
          finishClose();
        }
        break;
      case HARU_WS_KIND_AUDIO: {
        feedAudio(payload);
        const now = performance.now();
        // Only buffer audio while her utterance is actually being spoken:
        // listening frames after the speech stops must not lengthen the
        // replay of what she said. A fresh turn's leading audio buffers
        // only within LEADING_AUDIO_WINDOW_MS of the previous close (or
        // from session start when nothing ever closed).
        const speaking =
          lastUtteranceTextAt >= 0 && now - lastUtteranceTextAt < FLOOR_TAKE_DELAY_MS;
        const leadingOpen =
          lastUtteranceTextAt < 0 &&
          (utteranceClosedAt === null || now - utteranceClosedAt < LEADING_AUDIO_WINDOW_MS);
        if (speaking || leadingOpen) {
          pendingUtteranceAudio.push(payload.slice());
        }
        // 许洁's own ending: her text silent past the close window while
        // frames keep arriving = she finished; the message leaves now.
        if (
          pendingUtteranceText &&
          lastUtteranceTextAt >= 0 &&
          now - lastUtteranceTextAt >= CLOSE_AFTER_TEXT_MS
        ) {
          closeUtterance();
        }
        break;
      }
      case HARU_WS_KIND_TEXT: {
        const text = new TextDecoder().decode(payload).trim();
        if (text.startsWith('[error]')) {
          fail(text);
        } else if (text) {
          lastTranscriptAt = performance.now();
          options.onTranscript?.(text);
          // An interruption — a text gap past the turn boundary — closes
          // the utterance on screen before this delta starts a new one.
          // Punctuation never splits: one uninterrupted speech stays one
          // message however many sentences it contains.
          const now = lastTranscriptAt;
          if (pendingUtteranceText && now - lastUtteranceTextAt >= TURN_GAP_MS) closeUtterance();
          pendingUtteranceText += text;
          lastUtteranceTextAt = now;
        }
        break;
      }
      case HARU_WS_KIND_PING:
        break;
      default:
        log.debug(
          `Unknown Haru message kind 0x${kind.toString(16)} (${bytesToBase64Preview(bytes)})`,
        );
    }
  }

  function finishClose() {
    stopDrain();
    // A sentence still in flight when the session ends leaves with it,
    // rather than vanishing from the caption strip.
    closeUtterance();
    encoder?.close();
    encoder = null;
    decoder?.close();
    decoder = null;
    muxer = null;
    setState('closed');
    stopResolve?.();
  }

  function teardownCapture() {
    for (const node of workletNodes) {
      node.port.onmessage = null;
      node.disconnect();
    }
    workletNodes = [];
    source?.disconnect();
    source = null;
    for (const track of stream?.getTracks() ?? []) track.stop();
    stream = null;
    void captureContext?.close().catch(() => undefined);
    captureContext = null;
  }

  function stopDrain() {
    if (drainTimer) clearInterval(drainTimer);
    drainTimer = null;
  }

  let startSettled = false;
  let startResolve: (() => void) | null = null;
  let stopResolve: (() => void) | null = null;

  return {
    state: () => currentState,

    replay(audio: Uint8Array) {
      if (audio.byteLength === 0) return;
      replayUtteranceAudio(audio, ensurePlaybackContext());
    },

    takeLearnerUtteranceAudio() {
      if (pendingLearnerAudio.length === 0) return null;
      const total = pendingLearnerAudio.reduce((sum, part) => sum + part.byteLength, 0);
      const audio = new Uint8Array(total);
      let offset = 0;
      for (const part of pendingLearnerAudio) {
        audio.set(part, offset);
        offset += part.byteLength;
      }
      const frameCount = pendingLearnerAudio.length;
      pendingLearnerAudio = [];
      learnerAudioBytes = 0;
      learnerEverSpoke = false;
      learnerQuietMs = 0;
      // 上行一帧 HARU_FRAME_SAMPLES 样本 @ 24 kHz。
      const durationMs = Math.round(
        frameCount * (HARU_FRAME_SAMPLES / HARU_CAPTURE_SAMPLE_RATE) * 1000,
      );
      return { audio, durationMs };
    },

    start() {
      if (startPromise) return startPromise;
      startPromise = new Promise<void>((resolve, reject) => {
        startResolve = resolve;
        const settleStart = (fn: () => void) => {
          if (startSettled) return;
          startSettled = true;
          fn();
        };
        setState('connecting');
        // Warm the capture context INSIDE the click gesture: the prompt run
        // takes seconds on a slow server, and by the time `getUserMedia`
        // resolves a fresh `AudioContext` may start suspended under
        // Chrome's autoplay policy — a suspended context never fires
        // `onaudioprocess`, so the uplink would sit at zero frames. Created
        // and resumed now (transient activation still valid), the context
        // runs when the frames are needed.
        if (!captureContext) {
          try {
            captureContext = new AudioContext({ sampleRate: HARU_CAPTURE_SAMPLE_RATE });
            void captureContext.resume();
          } catch {
            captureContext = null;
          }
        }
        const warmContext = captureContext;
        socket = new WebSocket(options.chatUrl);
        socket.binaryType = 'arraybuffer';
        socket.onmessage = handleSocketMessage;
        socket.onerror = () => {
          if (currentState !== 'listening') {
            fail('The Haru voice connection failed to open.');
            settleStart(() => reject(new Error('socket error')));
          }
        };
        socket.onclose = () => {
          finishClose();
          settleStart(() => reject(new Error('The voice connection closed before the handshake.')));
        };
        void (async () => {
          try {
            stream = await navigator.mediaDevices.getUserMedia({
              audio: {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
                // 选定的麦克风经 ideal 约束生效;设备拔掉/改名时
                // 系统默认接住,不因选错设备开不了口。
                ...(options.inputDeviceId ? { deviceId: { ideal: options.inputDeviceId } } : {}),
              },
            });
            const context =
              warmContext ?? new AudioContext({ sampleRate: HARU_CAPTURE_SAMPLE_RATE });
            captureContext = context;
            void context.resume();
            source = context.createMediaStreamSource(stream);
            // 采集走 AudioWorklet(ScriptProcessor 已弃用,Chrome 控制台
            // 每次开会话刷两条警告)。worklet 只搬运:每 128 样本量子
            // 一块 postMessage 回主线程,pump 的全部逻辑留在闭包里——
            // 帧攒够 960 才编码上行,变长输入对它无害。
            const workletUrl = URL.createObjectURL(
              new Blob(
                [
                  `class HaruCaptureProcessor extends AudioWorkletProcessor {
                     process(inputs) {
                       const input = inputs[0];
                       if (input && input[0] && input[0].length > 0) {
                         this.port.postMessage(input[0].slice(), [input[0].buffer]);
                       }
                       return true;
                     }
                   }
                   registerProcessor('haru-capture', HaruCaptureProcessor);`,
                ],
                { type: 'application/javascript' },
              ),
            );
            await context.audioWorklet.addModule(workletUrl);
            URL.revokeObjectURL(workletUrl);
            // 本项目的 lib.dom 快照没把 createAudioWorkletNode 标进
            // AudioContext——Chromium 实机有,类型层面补一行。
            const workletNode = (
              context as AudioContext & {
                createAudioWorkletNode(base: BaseAudioContext, name: string): AudioWorkletNode;
              }
            ).createAudioWorkletNode(context, 'haru-capture');
            workletNode.port.onmessage = (event: MessageEvent<Float32Array>) =>
              pumpMicrophone(event.data);
            workletNode.port.start();
            workletNode.connect(context.destination);
            source.connect(workletNode);
            workletNodes.push(workletNode);
          } catch (error) {
            fail(`Microphone: ${error instanceof Error ? error.message : String(error)}`);
            settleStart(() => reject(error instanceof Error ? error : new Error(String(error))));
          }
        })();
      });
      return startPromise;
    },

    stop() {
      // Resolves via `finishClose()` when the socket finally closes; a stop
      // on an already-closed session resolves immediately.
      if (currentState === 'closed') return Promise.resolve();
      if (stopPromise) return stopPromise;
      stopPromise = new Promise<void>((resolve) => {
        stopResolve = resolve;
      });
      stopped = true;
      // 拉取式的学员音频缓存:会话结束后未拉走的碎片不再属于任何人。
      pendingLearnerAudio = [];
      learnerAudioBytes = 0;
      learnerEverSpoke = false;
      learnerQuietMs = 0;
      teardownCapture();
      setState('draining');
      lastTranscriptAt = performance.now();
      // Keep the socket open and keep reading until the model's voice has
      // gone quiet, mirroring the live tests' silent-tail drain. The uplink
      // simply stops; Haru's server closes an idle conversation on its own
      // receive timeout, and a second handshake ends our drain.
      drainTimer = setInterval(() => {
        if (performance.now() - lastTranscriptAt > DRAIN_QUIET_SECONDS * 1000) {
          socket?.close();
        }
      }, 500);
      return stopPromise;
    },
  };
}
