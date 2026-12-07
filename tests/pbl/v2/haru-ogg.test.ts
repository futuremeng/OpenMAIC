/**
 * PBL v2 Ogg muxer/demuxer tests — the framing seam between WebCodecs' bare
 * Opus packets and Haru's Ogg-framed socket. Round-trips through the exact
 * page bytes the muxer emits, fed to the demuxer in hostile chunk sizes
 * (one byte at a time, magic split across feeds, whole messages).
 */
import { describe, expect, it } from 'vitest';

import {
  HaruOggDemuxer,
  HaruOggMuxer,
  oggCrc,
  opusHeadPacket,
  opusTagsPacket,
} from '@/lib/pbl/v2/haru/ogg';

function fakePacket(seed: number, length: number): Uint8Array {
  const packet = new Uint8Array(length);
  for (let j = 0; j < length; j++) packet[j] = (seed * 31 + j * 7) % 251;
  return packet;
}

describe('HaruOggMuxer + HaruOggDemuxer round trip', () => {
  it('recovers packets across header, boundary and multi-page cases', () => {
    const muxer = new HaruOggMuxer(1234);
    const sizes = [19, 12, 255, 254, 256, 510, 3, 1300, 1];
    const packets = sizes.map((size, i) => fakePacket(i + 1, size));
    const pages = packets.flatMap((packet) => muxer.page(packet));
    const stream = concat(pages);

    const demuxer = new HaruOggDemuxer();
    const recovered = demuxer.feed(stream);
    // The first page carries OpusHead + OpusTags + the first packet.
    expect(recovered).toHaveLength(packets.length + 2);
    expect(String.fromCharCode(...recovered[0]!.subarray(0, 8))).toBe('OpusHead');
    expect(String.fromCharCode(...recovered[1]!.subarray(0, 8))).toBe('OpusTags');
    for (let i = 0; i < packets.length; i++) {
      expect(recovered[i + 2]).toEqual(packets[i]);
    }
  });

  it('reassembles a stream fed one byte at a time', () => {
    const muxer = new HaruOggMuxer(99);
    const packet = fakePacket(7, 1300); // spans several pages' lacing
    const pages = muxer.page(packet);
    const stream = concat(pages);
    const demuxer = new HaruOggDemuxer();
    let recovered: Uint8Array[] = [];
    for (const byte of stream) recovered = recovered.concat(demuxer.feed(Uint8Array.of(byte)));
    expect(recovered).toHaveLength(3);
    expect(recovered[2]).toEqual(packet);
  });

  it('keeps a packet whole across page boundaries', () => {
    const muxer = new HaruOggMuxer(5);
    // 600 bytes = 255 + 255 + 90: one packet, its middle segments filling
    // the page's lacing; the demuxer must not split it at the page edge.
    const packet = fakePacket(3, 600);
    const recovered = new HaruOggDemuxer().feed(concat(muxer.page(packet)));
    expect(recovered).toHaveLength(3);
    expect(recovered[2]).toEqual(packet);
  });
});

describe('page structure', () => {
  it('writes a verifiable CRC and the right granule progression', () => {
    const muxer = new HaruOggMuxer(77);
    const first = muxer.page(fakePacket(1, 19))[0]!;
    const second = muxer.page(fakePacket(2, 320))[0]!;
    // The identity a reader checks (the one sphn and ffmpeg's writers pass):
    // CRC over the page with its CRC field zeroed equals the stored field.
    const zeroed = (page: Uint8Array) => {
      const copy = page.slice();
      new DataView(copy.buffer).setUint32(22, 0, true);
      return copy;
    };
    for (const page of [first, second]) {
      const stored = new DataView(page.buffer).getUint32(22, true);
      expect(oggCrc(zeroed(page))).toBe(stored);
    }
    const granule = (page: Uint8Array) =>
      new DataView(page.buffer).getUint32(6, true) +
      new DataView(page.buffer).getUint32(10, true) * 0x100000000;
    // Header page rides the first audio packet: one 133 ms packet elapsed.
    expect(granule(first)).toBe(6400);
    expect(granule(second)).toBe(12800);
    expect(first[5]! & 0x02).toBe(0x02); // BOS on the first page only
    expect(second[5]! & 0x02).toBe(0);
  });

  it('gives oversized first packets their own page instead of a truncated lacing byte', () => {
    const muxer = new HaruOggMuxer(3);
    const pages = muxer.page(fakePacket(4, 600));
    // Header-only BOS page, then the 600-byte packet laced 255/255/90.
    expect(pages).toHaveLength(2);
    expect(pages[0]![26]).toBe(2);
    expect(pages[1]![26]).toBe(3);
    expect([...pages[1]!.subarray(27, 30)]).toEqual([255, 255, 90]);
    const recovered = new HaruOggDemuxer().feed(concat(pages));
    expect(recovered).toHaveLength(3);
    expect(recovered[2]).toHaveLength(600);
  });

  it('emits well-formed OpusHead / OpusTags', () => {
    const head = opusHeadPacket();
    const view = new DataView(head.buffer);
    expect(String.fromCharCode(...head.subarray(0, 8))).toBe('OpusHead');
    expect(view.getUint16(10, true)).toBe(156); // 6.5 ms preskip at 24 kHz
    expect(view.getUint32(12, true)).toBe(24000);
    expect(head[9]).toBe(1);
    const tags = opusTagsPacket('test');
    expect(String.fromCharCode(...tags.subarray(0, 8))).toBe('OpusTags');
    expect(new DataView(tags.buffer).getUint32(8, true)).toBe(4);
    expect(String.fromCharCode(...tags.subarray(12, 16))).toBe('test');
    expect(new DataView(tags.buffer).getUint32(tags.length - 4, true)).toBe(0);
  });
});

function concat(pages: Uint8Array[]): Uint8Array {
  const total = pages.reduce((sum, page) => sum + page.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const page of pages) {
    out.set(page, offset);
    offset += page.length;
  }
  return out;
}
