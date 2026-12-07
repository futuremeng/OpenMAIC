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
    return { onaudioprocess: null, connect() {}, disconnect() {} };
  }
}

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
  sockets = [];
  decoderConfigs = [];
  decodedPackets = [];
  flushed = [];
  const g = globalThis as Record<string, unknown>;
  g.WebSocket = FakeWebSocket;
  g.AudioDecoder = FakeAudioDecoder;
  g.AudioEncoder = class {
    constructor(_init: unknown) {}
    configure() {}
    encode() {}
    close() {}
  };
  g.AudioContext = FakeAudioContext;
  g.EncodedAudioChunk = FakeEncodedAudioChunk;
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
  it('joins per-frame text deltas into caption segments, closing on sentence end', async () => {
    const packetA = Uint8Array.from([10, 20, 30]);
    const packetB = Uint8Array.from([40, 50]);
    const { socket, utterances } = await startedClient({ chatUrl: 'ws://test' });

    // Haru's text is a per-frame delta stream; a segment closes only when
    // the joined text ends on sentence-ending punctuation.
    socket.emit(HARU_WS_KIND_AUDIO, oggPayload([packetA]));
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('先说说'));
    expect(utterances).toHaveLength(0);
    socket.emit(HARU_WS_KIND_AUDIO, oggPayload([packetB]));
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('市场——')); 
    expect(utterances).toHaveLength(0);
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('这本书好在哪?'));

    expect(utterances).toHaveLength(1);
    expect(utterances[0]!.text).toBe('先说说市场——这本书好在哪?');
    // The buffered audio is the verbatim wire bytes: replayable as-is.
    // Two muxer runs were concatenated, so both header pairs ride along.
    const demuxed = new (await import('@/lib/pbl/v2/haru/ogg')).HaruOggDemuxer();
    const recovered = demuxed.feed(utterances[0]!.audio);
    expect(recovered).toContainEqual(packetA);
    expect(recovered).toContainEqual(packetB);

    // A following sentence closes its own segment; no audio arrived for it.
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('别急。'));
    expect(utterances).toHaveLength(2);
    expect(utterances[1]!.text).toBe('别急。');
    expect(utterances[1]!.audio.byteLength).toBe(0);
  });

  it('splits on a speaking pause when the transcript carries no punctuation', async () => {
    vi.useFakeTimers();
    const { socket, utterances } = await startedClient({ chatUrl: 'ws://test' });

    // 许洁's transcript runs without sentence punctuation in practice, so
    // a 1.5 s text gap is the boundary that matters.
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('喂'));
    vi.advanceTimersByTime(400);
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('听得到吗'));
    expect(utterances).toHaveLength(0); // still one breath

    vi.advanceTimersByTime(1600); // a real pause: she stopped
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('好'));
    expect(utterances).toHaveLength(1);
    expect(utterances[0]!.text).toBe('喂听得到吗');

    vi.advanceTimersByTime(300);
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('我说'));
    expect(utterances).toHaveLength(1); // same breath, joined, no closer yet
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode('。'));
    expect(utterances).toHaveLength(2); // the joined sentence closes on its punctuation
    expect(utterances[1]!.text).toBe('好我说。');
    socket.emit(HARU_WS_KIND_TEXT, new TextEncoder().encode(' ')); // blank delta: skipped
    expect(utterances).toHaveLength(2);

    vi.useRealTimers();
  });

  it('flushes a sentence still in flight when the session closes', async () => {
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