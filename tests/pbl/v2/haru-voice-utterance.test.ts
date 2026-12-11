/**
 * PBL v2 Haru voice-client: utterance pairing and replay.
 *
 * The socket seam under test: a turn's downlink audio arrives before its
 * transcript text, and the text is the turn's closing marker — the client
 * must hand `onUtterance` exactly the packets that accumulated for that
 * turn, and `replay()` must feed a buffered utterance's wire bytes back
 * through a fresh demux + decode pass without disturbing the live one.
 *
 * WebCodecs and WebSocket are stubbed at the global level; the Ogg round
 * trip is the real muxer/demuxer from `haru/ogg.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetLiveStores } from '@/lib/pbl/v2/haru/live-transcript-store';

import { HaruOggMuxer } from '@/lib/pbl/v2/haru/ogg';
import {
  HARU_WS_KIND_AUDIO,
  HARU_WS_KIND_HANDSHAKE,
  HARU_WS_KIND_TEXT,
  createHaruVoiceClient,
  type HaruUtterance,
} from '@/lib/pbl/v2/haru/voice-client';

interface MockSocket {
  binaryType: string;
  readyState: number;
  onmessage: ((event: { data: ArrayBuffer }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
  sent: Uint8Array[];
  emit(kind: number, payload?: Uint8Array): void;
}

let sockets: MockSocket[] = [];
let decoderConfigs: { codec: string; sampleRate: number }[] = [];
let decodedPackets: Uint8Array[][] = [];
let flushed: number[] = [];
let encoderOutputs: ((chunk: { byteLength: number; copyTo: (dst: Uint8Array) => void }) => void)[] =
  [];

/** 手动触发一次编码器 output——和真机一样产出 Ogg 页;学员侧缓存就
 *  在这些页上。 */
function emitEncodedPage(bytes: Uint8Array): void {
  const output = encoderOutputs[encoderOutputs.length - 1];
  output?.({ byteLength: bytes.length, copyTo: (dst) => dst.set(bytes) });
}

class FakeWebSocket {
  static OPEN = 1;
  binaryType = 'arraybuffer';
  readyState = FakeWebSocket.OPEN;
  onmessage: MockSocket['onmessage'] = null;
  onerror: MockSocket['onerror'] = null;
  onclose: MockSocket['onclose'] = null;
  sent: Uint8Array[] = [];
  url: string;
  constructor(url: string) {
    this.url = url;
    sockets.push(this as unknown as MockSocket);
  }
  send(data: Uint8Array) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  emit(kind: number, payload: Uint8Array = new Uint8Array()) {
    const frame = new Uint8Array(1 + payload.byteLength);
    frame[0] = kind;
    frame.set(payload, 1);
    this.onmessage?.({ data: frame.buffer });
  }
}

class FakeAudioDecoder {
  output: ((audio: unknown) => void) | null;
  packets: Uint8Array[] = [];
  constructor(init: { output: (audio: unknown) => void; error: (e: Error) => void }) {
    this.output = init.output;
    decoderConfigs.push({ codec: '', sampleRate: 0 });
    decodedPackets.push(this.packets);
  }
  configure(config: { codec: string; sampleRate: number }) {
    const slot = decoderConfigs.length - 1;
    decoderConfigs[slot] = { codec: config.codec, sampleRate: config.sampleRate };
  }
  decode(chunk: { data: Uint8Array }) {
    const packets = decodedPackets[decodedPackets.length - 1];
    packets.push(chunk.data.slice());
  }
  flush() {
    flushed.push(decodedPackets.length - 1);
    return Promise.resolve();
  }
  close() {}
}

// 采集用 `new AudioWorkletNode(context, name)`(实机 API;
// createAudioWorkletNode 是从未实现的提案)——node 环境没有这个
// 全局,测试装一个形状一致的,节点进同一个 processors 队列。
if (typeof globalThis.AudioWorkletNode === 'undefined') {
  (globalThis as Record<string, unknown>).AudioWorkletNode = class {
    connect() {}
    disconnect() {}
    port = {
      onmessage: null as null | ((event: { data: Float32Array }) => void),
      start() {},
    };
    constructor() {
      processors.push(this as never);
    }
  };
}

class FakeAudioContext {
  sampleRate: number;
  currentTime = 0;
  state = 'running';
  destination = {};
  constructor(init?: { sampleRate?: number }) {
    this.sampleRate = init?.sampleRate ?? 48000;
  }
  resume() {
    return Promise.resolve();
  }
  close() {
    return Promise.resolve();
  }
  createBuffer(_channels: number, _length: number, _rate: number) {
    return { getChannelData: () => new Float32Array(_length), duration: _length / _rate };
  }
  createBufferSource() {
    return { buffer: null, connect() {}, start() {}, stop() {} };
  }
  createMediaStreamSource() {
    return { connect() {}, disconnect() {} };
  }
  createScriptProcessor() {
    const node = {
      onaudioprocess: null as
        | null
        | ((e: { inputBuffer: { getChannelData: () => Float32Array } }) => void),
      connect() {},
      disconnect() {},
    };
    processors.push(node);
    return node;
  }
  // 采集已迁 AudioWorklet:桩出 addModule + 节点,port.onmessage 是
  // 测试驱动 pump 的把手(和旧 onaudioprocess 同款角色)。
  audioWorklet = { addModule: (_url: string) => Promise.resolve() };
  createAudioWorkletNode() {
    const node = {
      onaudioprocess: null as
        | null
        | ((e: { inputBuffer: { getChannelData: () => Float32Array } }) => void),
      connect() {},
      disconnect() {},
      port: {
        onmessage: null as null | ((event: { data: Float32Array }) => void),
        start() {},
      },
    };
    processors.push(node);
    workletNodes.push(node);
    return node;
  }
}

const workletNodes: {
  port: { onmessage: ((event: { data: Float32Array }) => void) | null; start(): void };
  connect(): void;
  disconnect(): void;
  onaudioprocess: ((e: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | null;
}[] = [];

let processors: {
  onaudioprocess: ((e: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | null;
  /** AudioWorklet 采集的把手;ScriptProcessor 桩没有这个口。 */
  port?: { onmessage: ((event: { data: Float32Array }) => void) | null; start(): void };
  connect(): void;
  disconnect(): void;
}[] = [];

class FakeEncodedAudioChunk {
  data: Uint8Array;
  constructor(init: { data: Uint8Array }) {
    this.data = init.data;
  }
}

function oggPayload(packets: Uint8Array[]): Uint8Array {
  const muxer = new HaruOggMuxer(4242);
  const pages = packets.flatMap((packet) => muxer.page(packet));
  const total = pages.reduce((sum, page) => sum + page.byteLength, 0);
  const stream = new Uint8Array(total);
  let offset = 0;
  for (const page of pages) {
    stream.set(page, offset);
    offset += page.byteLength;
  }
  return stream;
}

function framed(kind: number, payload: Uint8Array): ArrayBuffer {
  const frame = new Uint8Array(1 + payload.byteLength);
  frame[0] = kind;
  frame.set(payload, 1);
  return frame.buffer;
}

beforeEach(() => {
  resetLiveStores();
  resetLiveStores();
  sockets = [];
  processors = [];
  encoderOutputs = [];
  decoderConfigs = [];
  decodedPackets = [];
  flushed = [];
  const g = globalThis as Record<string, unknown>;
  g.WebSocket = FakeWebSocket;
  g.AudioDecoder = FakeAudioDecoder;
  g.AudioEncoder = class {
    constructor(init: {
      output: (chunk: { byteLength: number; copyTo: (dst: Uint8Array) => void }) => void;
    }) {
      encoderOutputs.push(init.output);
    }
    configure() {}
    encode() {}
    close() {}
  };
  g.AudioContext = FakeAudioContext;
  g.EncodedAudioChunk = FakeEncodedAudioChunk;
  g.AudioData = class {
    data: unknown;
    constructor(init: unknown) {
      this.data = init;
    }
    close() {}
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: () =>
          Promise.resolve({
            getTracks: () => [{ stop() {} }],
          }),
      },
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  const g = globalThis as Record<string, unknown>;
  delete g.AudioData;
  delete g.WebSocket;
  delete g.AudioDecoder;
  delete g.AudioEncoder;
  delete g.AudioContext;
  delete g.EncodedAudioChunk;
});

async function startedClient(options: Parameters<typeof createHaruVoiceClient>[0]) {
  const utterances: HaruUtterance[] = [];
  const client = createHaruVoiceClient({
    ...options,
    onUtterance: (utterance) => utterances.push(utterance),
  });
  const started = client.start();
  const socket = sockets[0]!;
  socket.emit(HARU_WS_KIND_HANDSHAKE);
  await started;
  return { client, socket, utterances };
}

describe('Haru voice client utterance pairing', () => {
  it('keeps one uninterrupted speech as ONE message however many sentences it has', async () => {
    const packetA = Uint8Array.from([10, 20, 30]);
    const packetB = Uint8Array.from([40, 50]);
    // 定时器从头就是假时钟(与下一条用例同一写法):半真半假时
    // 断句间隙按真 performance 记时、 advanceTimersByTime 推不动,
    // 机器一慢 7000-真实耗时 就不到 6000 门槛,本机反复跑 3/6 翻红。
    vi.useFakeTimers();
    const { socket, utterances } = await startedClient({ chatUrl: 'ws://test' });

    // 许洁 speaks straight through: sentence punctuation does NOT split —
    // one uninterrupted utterance lands as one message.
    socket.emit(HARU_WS_KIND_AUDIO, oggPayload([packetA]));
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('先说说'));
    socket.emit(HARU_WS_KIND_AUDIO, oggPayload([packetB]));
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('市场。'));
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('这本书好在哪?'));
    expect(utterances).toHaveLength(0);

    // 苏晚清 takes the floor: the next delta arrives past the turn gap and
    // the whole speech leaves as one message with both packets buffered.
    vi.useFakeTimers();
    vi.advanceTimersByTime(7000);
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('好,我接着说'));
    expect(utterances).toHaveLength(1);
    expect(utterances[0]!.text).toBe('先说说市场。这本书好在哪?');
    const demuxed = new (await import('@/lib/pbl/v2/haru/ogg')).HaruOggDemuxer();
    const recovered = demuxed.feed(utterances[0]!.audio);
    expect(recovered).toContainEqual(packetA);
    expect(recovered).toContainEqual(packetB);
  });

  it('a deliberation pause stays in the same message; only a 6 s gap splits', async () => {
    vi.useFakeTimers();
    const { socket, utterances } = await startedClient({ chatUrl: 'ws://test' });

    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('喂'));
    vi.advanceTimersByTime(5000); // 许洁 thinking it over — same speech
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('听得到吗'));
    expect(utterances).toHaveLength(0);

    vi.advanceTimersByTime(6100); // past the fallback gap: 苏晚清 interjected
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('好'));
    expect(utterances).toHaveLength(1);
    expect(utterances[0]!.text).toBe('喂听得到吗');

    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode(' ')); // blank delta: skipped
    expect(utterances).toHaveLength(1);
    vi.useRealTimers();
  });

  it('keeps listening frames out of the replay buffer', async () => {
    vi.useFakeTimers();
    const speechPacket = Uint8Array.from([11, 12]);
    const { socket, utterances } = await startedClient({ chatUrl: 'ws://test' });

    // Her speech: audio ahead of its first delta still buffers (the frame's
    // audio rides ahead of its text).
    socket.emit(HARU_WS_KIND_AUDIO, oggPayload([speechPacket]));
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('收不收?'));

    // 苏晚清 answers for a while: 许洁's listening frames must not join.
    vi.advanceTimersByTime(2000);
    socket.emit(HARU_WS_KIND_AUDIO, oggPayload([Uint8Array.from([99, 99])]));

    vi.advanceTimersByTime(6100);
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('我说。'));
    expect(utterances).toHaveLength(1);
    const recovered = new (await import('@/lib/pbl/v2/haru/ogg')).HaruOggDemuxer().feed(
      utterances[0]!.audio,
    );
    expect(recovered).toContainEqual(speechPacket);
    expect(recovered).not.toContainEqual(Uint8Array.from([99, 99]));
    vi.useRealTimers();
  });

  it('苏晚清 taking the floor closes 许洁的 utterance the moment she answers', async () => {
    vi.useFakeTimers();
    const { socket, utterances } = await startedClient({ chatUrl: 'ws://test' });

    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('这本书好在哪?'));
    vi.advanceTimersByTime(1200); // 许洁 has stopped; the floor is open

    // 苏晚清 answers on the mic: sustained speech-level energy.
    const chunkLen = 4096;
    const loud = new Float32Array(chunkLen).fill(0.1);
    const node = processors[processors.length - 1]!;
    for (let i = 0; i < 5; i++) {
      node.port?.onmessage?.({ data: loud });
    }

    // 许洁 picks the thread back up: her question left as one message.
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('好,你接着说'));
    expect(utterances).toHaveLength(1);
    expect(utterances[0]!.text).toBe('这本书好在哪?');

    // A cough between answers resets the run instead of triggering.
    const quiet = new Float32Array(chunkLen); // rms 0
    node.port?.onmessage?.({ data: quiet });
    for (let i = 0; i < 3; i++) {
      node.port?.onmessage?.({ data: loud });
    }
    node.port?.onmessage?.({ data: quiet });
    for (let i = 0; i < 3; i++) {
      node.port?.onmessage?.({ data: loud });
    }
    expect(utterances).toHaveLength(1); // ~1 s of broken energy: no new floor-take

    vi.useRealTimers();
  });

  it('许洁 own speech does not trigger the floor-take (echo leak gated)', async () => {
    vi.useFakeTimers();
    const { socket, utterances } = await startedClient({ chatUrl: 'ws://test' });

    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('先说结论'));
    // She is still mid-sentence (text < 1 s old): loud mic energy does not
    // count as the learner taking the floor.
    vi.advanceTimersByTime(300);
    const chunkLen = 4096;
    const loud = new Float32Array(chunkLen).fill(0.1);
    const node = processors[processors.length - 1]!;
    for (let i = 0; i < 6; i++) {
      node.port?.onmessage?.({ data: loud });
    }
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('收还是不收?'));
    expect(utterances).toHaveLength(0); // one speech, echo and all

    vi.useRealTimers();
  });

  it('许洁的 own ending closes her message without waiting for an interruption', async () => {
    vi.useFakeTimers();
    const { socket, utterances } = await startedClient({ chatUrl: 'ws://test' });

    const speech = Uint8Array.from([21, 22]);
    socket.emit(HARU_WS_KIND_AUDIO, oggPayload([speech]));
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('收还是不收?'));
    expect(utterances).toHaveLength(0); // still mid-sentence

    // 4.5 s of silence with listening frames still arriving: she finished;
    // the message leaves on its own, and the listening frame stays out.
    vi.advanceTimersByTime(4600);
    socket.emit(HARU_WS_KIND_AUDIO, oggPayload([Uint8Array.from([77, 77])]));
    expect(utterances).toHaveLength(1);
    expect(utterances[0]!.text).toBe('收还是不收?');
    const recovered = new (await import('@/lib/pbl/v2/haru/ogg')).HaruOggDemuxer().feed(
      utterances[0]!.audio,
    );
    expect(recovered).toContainEqual(speech);
    expect(recovered).not.toContainEqual(Uint8Array.from([77, 77]));
    vi.useRealTimers();
  });

  it('苏晚清 long answer does not bleed listening silence into 许洁的 next turn', async () => {
    vi.useFakeTimers();
    const { socket, utterances } = await startedClient({ chatUrl: 'ws://test' });

    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('收还是不收?'));
    vi.advanceTimersByTime(4600);
    socket.emit(HARU_WS_KIND_AUDIO, oggPayload([Uint8Array.from([31])])); // self-close
    expect(utterances).toHaveLength(1);

    // 苏晚清 answers for 4 s: her listening frames pile up outside the
    // leading window and stay out of 许洁's next replay.
    vi.advanceTimersByTime(4000);
    socket.emit(HARU_WS_KIND_AUDIO, oggPayload([Uint8Array.from([55])]));

    // 许洁 resumes: her speech buffers again once her text flows.
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('好,你接着说'));
    socket.emit(HARU_WS_KIND_AUDIO, oggPayload([Uint8Array.from([62])]));
    vi.advanceTimersByTime(4600);
    socket.emit(HARU_WS_KIND_AUDIO, oggPayload([Uint8Array.from([88])]));
    expect(utterances).toHaveLength(2);
    const recovered = new (await import('@/lib/pbl/v2/haru/ogg')).HaruOggDemuxer().feed(
      utterances[1]!.audio,
    );
    expect(recovered).toContainEqual(Uint8Array.from([62]));
    expect(recovered).not.toContainEqual(Uint8Array.from([55])); // 苏's answer silence
    expect(recovered).not.toContainEqual(Uint8Array.from([88])); // post-ending listening
    vi.useRealTimers();
  });

  it('buffers 苏晚清 uplink audio while she speaks and hands it to take()', async () => {
    const { client } = await startedClient({ chatUrl: 'ws://test' });
    const node = processors[processors.length - 1]!;
    const chunkLen = 4096;
    const loud = new Float32Array(chunkLen).fill(0.1);
    const quiet = new Float32Array(chunkLen);

    node.port?.onmessage?.({ data: loud });
    emitEncodedPage(Uint8Array.from([10, 11]));
    node.port?.onmessage?.({ data: loud });
    emitEncodedPage(Uint8Array.from([12, 13]));

    // 2 s of quiet: past the 1.5 s tail — 许洁接话后的麦克风回声不进缓存。
    for (let i = 0; i < 12; i += 1) {
      node.port?.onmessage?.({ data: quiet });
    }
    emitEncodedPage(Uint8Array.from([14]));

    const taken = client.takeLearnerUtteranceAudio();
    expect(taken).not.toBeNull();
    expect(taken!.durationMs).toBe(80); // 2 frames × 40 ms
    const recovered = await import('@/lib/pbl/v2/haru/ogg').then((m) =>
      new m.HaruOggDemuxer().feed(taken!.audio),
    );
    // 前两页是 OpusHead/OpusTags 元数据,和重播时一样滤掉。
    const packets = recovered.filter(
      (p) => !(p.length >= 8 && p[0] === 0x4f && p[1] === 0x70 && p[2] === 0x75 && p[3] === 0x73),
    );
    expect(packets).toEqual([Uint8Array.from([10, 11]), Uint8Array.from([12, 13])]);
    expect(client.takeLearnerUtteranceAudio()).toBeNull(); // take clears the shelf
  });

  it('keeps 许洁 monologue echo out of the learner shelf until 苏 speaks', async () => {
    const { client } = await startedClient({ chatUrl: 'ws://test' });
    const node = processors[processors.length - 1]!;
    const quiet = new Float32Array(4096); // 苏晚清 hasn't spoken; mic carries
    for (let i = 0; i < 6; i += 1) {
      // 许洁's 40-min monologue leaking through the room.
      node.port?.onmessage?.({ data: quiet });
      emitEncodedPage(Uint8Array.from([i]));
    }
    expect(client.takeLearnerUtteranceAudio()).toBeNull();

    // 苏 picks up: from her first speech-level chunk the shelf opens.
    node.port?.onmessage?.({ data: new Float32Array(4096).fill(0.1) });
    emitEncodedPage(Uint8Array.from([77]));
    expect(client.takeLearnerUtteranceAudio()).not.toBeNull();
  });

  it('flushes an utterance still in flight when the session closes', async () => {
    const { socket, utterances } = await startedClient({ chatUrl: 'ws://test' });
    socket.emit(HARU_WS_KIND_AUDIO, oggPayload([Uint8Array.from([9, 9])]));
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('我再想想——'));
    expect(utterances).toHaveLength(0);

    // The server's closing marker triggers finishClose: the partial
    // sentence leaves with its audio rather than vanishing.
    socket.emit(HARU_WS_KIND_HANDSHAKE);
    expect(utterances).toHaveLength(1);
    expect(utterances[0]!.text).toBe('我再想想——');
    const recovered = new (await import('@/lib/pbl/v2/haru/ogg')).HaruOggDemuxer().feed(
      utterances[0]!.audio,
    );
    expect(recovered).toContainEqual(Uint8Array.from([9, 9]));
  });

  it('replay feeds a buffered utterance through its own decoder', async () => {
    const { client } = await startedClient({ chatUrl: 'ws://test' });

    // Replaying text-only or empty audio is a no-op.
    client.replay(new Uint8Array());
    expect(decodedPackets).toHaveLength(0);

    const packet = Uint8Array.from([7, 8, 9, 1, 2]);
    client.replay(oggPayload([packet]));
    expect(decodedPackets).toHaveLength(1);
    // The OpusHead/OpusTags metadata packets are skipped again on replay.
    expect(decodedPackets[0]).toHaveLength(1);
    expect(decodedPackets[0]![0]).toEqual(packet);
    expect(flushed).toHaveLength(1);
  });
});
