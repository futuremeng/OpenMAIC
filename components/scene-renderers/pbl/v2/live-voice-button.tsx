'use client';

/**
 * PBL v2 — 语音对练的 Live 按钮:一条连续的状态序列。
 *
 * 一颗状态点贯穿五个姿态,同一元素只换颜色与节奏,不跳形态——
 * 状态之间是「呼吸 → 连接脉冲 → LIVE 脉动 → 收尾」的连续演进:
 *
 *  - 未开:  灰点 2.8s 慢呼吸 —— 可用,等待激活
 *  - 连接中: 琥珀点 1.1s 快脉冲 + 轻微缩放 —— 正在够服务器
 *  - 在听:  红点脉动 + 外圈 ping —— 会话活着,麦开着
 *  - 收尾中: 紫点 2s 轻脉冲 —— 她的话轮闭合,等上行余量
 *  - 失败:  暗琥珀静点 + 按钮琥珀描边 —— 回到 Live,可再点
 *
 * 状态源与 `use-haru-voice` 的 `voice.state` 同一个,不存在两套真值。
 */

import { motion } from 'motion/react';

import { useI18n } from '@/lib/hooks/use-i18n';
import { cn } from '@/lib/utils/cn';
import type { HaruVoiceState } from '@/lib/pbl/v2/haru/voice-client';

const LIVE_STATES: ReadonlyArray<HaruVoiceState> = ['connecting', 'listening', 'draining'];

export function isVoiceLive(state: HaruVoiceState): boolean {
  return LIVE_STATES.includes(state);
}

interface DotPose {
  colorClass: string;
  animate: Record<string, number[] | number>;
  transition: { duration?: number; repeat?: number; ease?: 'easeInOut' };
}

function dotPose(state: HaruVoiceState, failed: boolean): DotPose {
  if (state === 'connecting') {
    return {
      colorClass: 'bg-amber-400',
      animate: { opacity: [0.45, 1, 0.45], scale: [0.85, 1.2, 0.85] },
      transition: { duration: 1.1, repeat: Infinity, ease: 'easeInOut' },
    };
  }
  if (state === 'draining') {
    return {
      colorClass: 'bg-violet-400',
      animate: { opacity: [0.55, 1, 0.55] },
      transition: { duration: 2, repeat: Infinity, ease: 'easeInOut' },
    };
  }
  if (state === 'listening') {
    return { colorClass: 'bg-rose-400', animate: { opacity: 1 }, transition: {} };
  }
  if (failed) {
    return { colorClass: 'bg-amber-500/70', animate: { opacity: 1 }, transition: {} };
  }
  // 未开:淡淡的呼吸——「可用,等待激活」的邀请,不是故障也不是催促。
  return {
    colorClass: 'bg-slate-400',
    animate: { opacity: [0.3, 0.7, 0.3] },
    transition: { duration: 2.8, repeat: Infinity, ease: 'easeInOut' },
  };
}

export function LiveVoiceButton({
  state,
  error,
  onStart,
  onStop,
}: {
  readonly state: HaruVoiceState;
  readonly error?: string;
  readonly onStart: () => void;
  readonly onStop: () => void;
}) {
  const { t } = useI18n();
  const live = isVoiceLive(state);
  const connecting = state === 'connecting';
  const draining = state === 'draining';
  const failed = !live && !!error;
  const pose = dotPose(state, failed);

  const label = !live
    ? 'Live'
    : connecting
      ? t('pbl.v2.scene.voiceStatusConnecting')
      : draining
        ? t('pbl.v2.scene.voiceStatusDraining')
        : 'LIVE';

  return (
    <button
      type="button"
      onClick={live ? onStop : onStart}
      title={live ? t('pbl.v2.scene.voiceStop') : t('pbl.v2.scene.voiceStart')}
      aria-label={live ? t('pbl.v2.scene.voiceStop') : t('pbl.v2.scene.voiceStart')}
      aria-live="polite"
      className={cn(
        'flex h-[38px] shrink-0 items-center gap-2 border-l border-white/[0.07] px-3 transition-colors duration-500',
        live
          ? connecting
            ? 'bg-amber-500/15 text-amber-200'
            : draining
              ? 'bg-violet-500/15 text-violet-200'
              : 'bg-rose-500/20 text-rose-100'
          : failed
            ? 'bg-[#101b32]/90 text-amber-200/90 ring-1 ring-inset ring-amber-400/30 hover:bg-[#16233f]/90'
            : 'bg-[#101b32]/90 text-white/75 hover:bg-[#16233f]/90 hover:text-white',
      )}
    >
      <span className="relative flex size-2.5 items-center justify-center">
        {state === 'listening' && (
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400 opacity-60" />
        )}
        <motion.span
          className={cn('relative inline-flex size-2 rounded-full', pose.colorClass)}
          animate={pose.animate}
          transition={pose.transition as never}
        />
      </span>
      <span className="text-[11px] font-semibold tracking-wide">{label}</span>
    </button>
  );
}
