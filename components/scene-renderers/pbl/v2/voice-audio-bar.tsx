'use client';

/**
 * 实时模式的音频条:语音形态和文本形态一眼可辨的那一条。
 *
 * 播放键 + 确定性波形 + 进度填充 + 时长。波形由话轮 id 派生——同一段
 * 发言每次渲染形状一致,不同发言形状不同;播放时进度扫过,扫过的段
 * 染上强调色。时长从语音架读(`utteranceDurationMs`),没上架音频条
 * 自己隐身——文本永远是记录,音频条只是记录的声音入口。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play } from 'lucide-react';

import { playUtterance, utteranceDurationMs } from '@/lib/pbl/v2/haru/voice-utterances';
import { cn } from '@/lib/utils/cn';

const BAR_COUNT = 28;

function formatDuration(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** 话轮 id 派生的确定性波形——同一发言永远同一形状。 */
function waveFor(id: string): number[] {
  let h = 2166136261;
  for (let i = 0; i < id.length; i += 1) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  const bars: number[] = [];
  for (let i = 0; i < BAR_COUNT; i += 1) {
    h = (Math.imul(h, 1103515245) + 12345) >>> 0;
    bars.push(4 + (h % 13)); // 4..16 px,在 16 px 槽里
  }
  return bars;
}

export function VoiceAudioBar({
  utteranceId,
  /** 许洁的气泡是琥珀,苏晚清的是紫——和气泡同族。 */
  tone,
}: {
  readonly utteranceId: string;
  readonly tone: 'amber' | 'violet';
}) {
  const durationMs = utteranceDurationMs(utteranceId);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const rafRef = useRef<number | null>(null);
  const bars = useMemo(() => waveFor(utteranceId), [utteranceId]);

  useEffect(
    () => () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  // 刷新后音频下架、消息还在:时长归零,音频条隐身。
  if (durationMs <= 0) return null;

  const stop = () => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    setPlaying(false);
    setProgress(0);
  };

  const play = () => {
    if (playing) {
      stop();
      return;
    }
    playUtterance(utteranceId);
    setPlaying(true);
    const started = performance.now();
    const tick = () => {
      const p = (performance.now() - started) / durationMs;
      if (p >= 1) {
        stop();
        return;
      }
      setProgress(p);
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  };

  const accent = tone === 'amber' ? 'bg-amber-200/90' : 'bg-violet-100/90';
  const idle = tone === 'amber' ? 'bg-amber-200/35' : 'bg-violet-100/35';
  const playedCut = Math.floor(progress * BAR_COUNT);

  return (
    <button
      type="button"
      onClick={play}
      aria-label={playing ? 'Stop' : 'Play'}
      className="flex items-center gap-1.5 rounded-lg px-1.5 py-1 transition-colors hover:bg-white/5"
    >
      <span className="flex h-5 w-5 items-center justify-center rounded-full border border-current/30">
        {playing ? (
          <Pause className="h-3 w-3" aria-hidden />
        ) : (
          <Play className="h-3 w-3 translate-x-[0.5px]" aria-hidden />
        )}
      </span>
      <span className="flex h-4 items-end gap-[2px]" aria-hidden>
        {bars.map((height, i) => (
          <span
            key={i}
            style={{ height }}
            className={cn(
              'w-[2px] rounded-full transition-colors',
              playing && i < playedCut ? accent : idle,
              playing && 'animate-pulse',
            )}
          />
        ))}
      </span>
      <span className="text-[10px] tabular-nums opacity-70">
        {formatDuration(durationMs)}
      </span>
    </button>
  );
}