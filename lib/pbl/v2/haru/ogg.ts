/**
 * PBL v2 — minimal Ogg/Opus muxer and demuxer for the Haru duplex socket.
 *
 * Haru's WebSocket speaks Ogg-framed Opus in both directions (its server
 * wraps frames through `sphn.OpusStreamReader/Writer`), while the browser's
 * WebCodecs `AudioEncoder`/`AudioDecoder` speak bare Opus packets. This
 * module is the framing seam between them — no transcoding, no buffering
 * policy, just bytes in and bytes out:
 *
 * - `HaruOggMuxer`: header packets (OpusHead/OpusTags) then one page per
 *   encoded 133 ms packet. Granule positions count 48 kHz samples, the
 *   Opus stream's fixed granule rate, so a 3200-sample 24 kHz frame
 *   advances by 6400.
 * - `HaruOggDemuxer`: incremental, page-at-a-time; emits a complete packet
 *   once its last segment byte arrives. A packet may span pages, and a page
 *   may carry parts of several packets — the segment table is parsed for
 *   exactly that reason.
 *
 * The CRC is Ogg's own (poly 0x04c11db7, init 0, no reflection, no
 * inversion) over each fully-assembled page; readers verify it, but we
 * write it correctly and never check it on the way out.
 */

/** 48 kHz samples per 133 ms Opus packet — the default granule step, matching
 *  Haru's 133 ms conversation frame. Any valid packet duration works (the
 *  granule rate is 48 kHz regardless of the stream's encoded sample rate);
 *  the 20 ms WebCodecs frames use 960. */
export const GRANULES_PER_133MS = 6400;
/** 48 kHz granules per 20 ms Opus packet (the uplink's WebCodecs frame size). */
export const GRANULES_PER_20MS = 960;

const OGG_BOS = 0x02; // beginning-of-stream

// ---------------------------------------------------------------------------
// CRC (table-driven, standard Ogg parameters)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n << 24;
    for (let k = 0; k < 8; k++) c = c & 0x80000000 ? ((c << 1) ^ 0x04c11db7) >>> 0 : (c << 1) >>> 0;
    table[n] = c >>> 0;
  }
  return table;
})();

export function oggCrc(data: Uint8Array): number {
  let crc = 0;
  for (const byte of data) crc = (CRC_TABLE[(crc >>> 24) ^ byte]! ^ ((crc << 8) >>> 0)) >>> 0;
  return crc >>> 0;
}

// ---------------------------------------------------------------------------
// Header packets
// ---------------------------------------------------------------------------

/** The OpusHead identification packet for one mono 24 kHz stream. Pre-skip
 *  is the encoder's 6.5 ms (312 samples at 48 kHz, 156 at 24 kHz); decoders
 *  trim it, so a correct value only shaves latency. */
export function opusHeadPacket(sampleRate = 24000, channels = 1): Uint8Array {
  const preskip = Math.round((312 * sampleRate) / 48000);
  const head = new Uint8Array(19);
  const view = new DataView(head.buffer);
  head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0); // "OpusHead"
  head[8] = 0; // version
  head[9] = channels;
  view.setUint16(10, preskip, true);
  view.setUint32(12, sampleRate, true);
  view.setInt16(16, 0, true); // output gain
  head[18] = 0; // stream mapping family (mono)
  return head;
}

/** The OpusTags comment packet: a vendor string, no user comments. */
export function opusTagsPacket(vendor = 'OpenMAIC Haru client'): Uint8Array {
  const vendorBytes = new TextEncoder().encode(vendor);
  const tags = new Uint8Array(12 + vendorBytes.length + 4);
  const view = new DataView(tags.buffer);
  tags.set([0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73], 0); // "OpusTags"
  view.setUint32(8, vendorBytes.length, true);
  tags.set(vendorBytes, 12);
  view.setUint32(tags.length - 4, 0, true); // 0 user comment lists
  return tags;
}

// ---------------------------------------------------------------------------
// Page framing
// ---------------------------------------------------------------------------

/** Lacing values: a 255 byte segment continues, < 255 ends a packet, so a
 *  packet's tail is split 255/255/…/rest. An exactly-255 packet needs a
 *  trailing zero segment to be distinguishable — `segmentTable` below
 *  handles it. */
function segmentTable(length: number): number[] {
  if (length === 0) return [0];
  const full = Math.floor(length / 255);
  const rest = length % 255;
  const table: number[] = new Array(full + (rest > 0 ? 1 : 0));
  for (let i = 0; i < full; i++) table[i] = 255;
  if (rest > 0 || full === 0) table[table.length - 1] = rest > 0 ? rest : 0;
  if (length % 255 === 0) table.push(0); // exact multiple: lacing must terminate
  return rest === 0 ? [...Array(full).fill(255), 0] : table;
}

function writeUint64LE(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value >>> 0, true);
  view.setUint32(offset + 4, Math.floor(value / 0x100000000), true);
}

/** One page whose lacing table is `lacing` (one entry per packet in
 *  `payloads`, each byte count of its consecutive slice). Each lacing value
 *  must be < 255 so every packet terminates inside this page — true for
 *  every packet this client sends (audio 133 ms packets are small, and the
 *  header packets are 19 and ~40 bytes). */
export function oggPage(
  payloads: Uint8Array[],
  lacing: number[],
  {
    granule,
    serial,
    sequence,
    headerType,
  }: { granule: number; serial: number; sequence: number; headerType: number },
): Uint8Array {
  const payloadLength = payloads.reduce((sum, part) => sum + part.length, 0);
  const page = new Uint8Array(27 + lacing.length + payloadLength);
  const view = new DataView(page.buffer);
  // "OggS" little-endian: the magic's bytes in stream order are 4f 67 67 53,
  // so the LE word that stores them is 0x5367674f.
  view.setUint32(0, 0x5367674f, true);
  page[4] = 0; // version
  page[5] = headerType;
  writeUint64LE(view, 6, granule);
  view.setUint32(14, serial, true);
  view.setUint32(18, sequence, true);
  view.setUint32(22, 0, true); // CRC placeholder, filled below
  page[26] = lacing.length;
  page.set(lacing, 27);
  let offset = 27 + lacing.length;
  for (const part of payloads) {
    page.set(part, offset);
    offset += part.length;
  }
  view.setUint32(22, oggCrc(page), true);
  return page;
}

// ---------------------------------------------------------------------------
// HaruOggMuxer (uplink: WebCodecs packets → Ogg pages for the socket)
// ---------------------------------------------------------------------------

export class HaruOggMuxer {
  private sequence = 0;
  private packetIndex = 0;
  private headerWritten = false;
  readonly serial: number;
  private readonly granulesPerPacket: number;

  constructor(
    serial = Math.floor(Math.random() * 0x7fffffff),
    granulesPerPacket = GRANULES_PER_133MS,
  ) {
    this.serial = serial;
    this.granulesPerPacket = granulesPerPacket;
  }

  /** Ogg pages for one encoded 133 ms Opus packet. Call per encoder flush;
   *  the header packets ride the first page (BOS), each as its own laced
   *  segment so a demuxer sees them as the distinct packets they are. A
   *  lacing byte holds at most 255, so when the first audio packet does not
   *  fit as a single segment the headers get their own page instead. */
  page(opusPacket: Uint8Array): Uint8Array[] {
    const granule = (this.packetIndex + 1) * this.granulesPerPacket;
    this.packetIndex += 1;
    if (!this.headerWritten) {
      this.headerWritten = true;
      const head = opusHeadPacket();
      const tags = opusTagsPacket();
      if (opusPacket.length < 255) {
        const lacing = [head.length, tags.length, opusPacket.length];
        return [
          oggPage([head, tags, opusPacket], lacing, {
            granule,
            serial: this.serial,
            sequence: this.sequence++,
            headerType: OGG_BOS,
          }),
        ];
      }
      const headerPage = oggPage([head, tags], [head.length, tags.length], {
        granule: 0,
        serial: this.serial,
        sequence: this.sequence++,
        headerType: OGG_BOS,
      });
      const lacing = segmentTable(opusPacket.length);
      const packetPage = oggPage([opusPacket], lacing, {
        granule,
        serial: this.serial,
        sequence: this.sequence++,
        headerType: 0,
      });
      return [headerPage, packetPage];
    }
    const lacing = segmentTable(opusPacket.length);
    return [
      oggPage([opusPacket], lacing, {
        granule,
        serial: this.serial,
        sequence: this.sequence++,
        headerType: 0,
      }),
    ];
  }
}

// ---------------------------------------------------------------------------
// HaruOggDemuxer (downlink: socket messages → complete Opus packets)
// ---------------------------------------------------------------------------

export class HaruOggDemuxer {
  private buffer = new Uint8Array(0);
  /** Fragments of a packet whose terminal segment has not arrived yet — a
   *  page may end on a 255 lacing byte and the packet continues next page. */
  private pending: Uint8Array[] = [];
  private pendingLength = 0;

  /** Feed one socket message's bytes; returns every Opus packet completed
   *  by this feed, in arrival order. Bytes outside any page (never expected
   *  from Haru, tolerated here) are skipped to the next magic. */
  feed(chunk: Uint8Array): Uint8Array[] {
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.length);
    this.buffer = merged;
    const packets: Uint8Array[] = [];

    for (;;) {
      const start = findMagic(this.buffer);
      if (start < 0) {
        // Keep the last 3 bytes in case a magic straddles the buffer edge.
        this.buffer = this.buffer.subarray(Math.max(0, this.buffer.length - 3));
        break;
      }
      if (start > 0) this.buffer = this.buffer.subarray(start);
      if (this.buffer.length < 27) break;
      const segmentCount = this.buffer[26]!;
      if (this.buffer.length < 27 + segmentCount) break; // table still arriving
      const segments = this.buffer.subarray(27, 27 + segmentCount);
      let payloadLength = 0;
      for (const segment of segments) payloadLength += segment;
      const payloadStart = 27 + segmentCount;
      if (this.buffer.length < payloadStart + payloadLength) break; // payload still arriving

      const payload = this.buffer.subarray(payloadStart, payloadStart + payloadLength);
      this.buffer = this.buffer.subarray(payloadStart + payloadLength);

      let offset = 0;
      for (const segment of segments) {
        this.pending.push(payload.slice(offset, offset + segment));
        this.pendingLength += segment;
        offset += segment;
        if (segment < 255) {
          packets.push(concatFragments(this.pending, this.pendingLength));
          this.pending = [];
          this.pendingLength = 0;
        }
      }
    }
    return packets;
  }
}

function findMagic(buffer: Uint8Array): number {
  for (let i = 0; i + 4 <= buffer.length; i++) {
    if (
      buffer[i] === 0x4f &&
      buffer[i + 1] === 0x67 &&
      buffer[i + 2] === 0x67 &&
      buffer[i + 3] === 0x53
    ) {
      return i;
    }
  }
  return -1;
}

function concatFragments(parts: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
