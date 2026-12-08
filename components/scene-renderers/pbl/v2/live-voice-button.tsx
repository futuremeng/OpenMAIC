'use client';

/**
 * PBL v2 — 语音对练的 Live 按钮:一条连续的状态序列。
 *
 * 一颗状态点贯穿五个姿态,同一元素只换颜色与节奏,不跳形态——
 * 状态之间是「呼吸 → 连接脉冲 → LIVE 脉动 → 收尾」的连续演进:
 *
 *  - 未开:  白点 2.4s 慢呼吸 + 同频辉光 + 按钮 8% 软光 —— 可用,
 *           等待激活(三层动画都是纯 CSS 关键帧:实机上 LIVE 的
 *           CSS ping 一直正常,而 motion 的关键帧动画在这页从未
 *           跑起来过——不跟它较劲,整个按钮改用 CSS 家族)
 *  - 连接中: 琥珀点 0.9s 快脉冲 + 轻微缩放 —— 正在够服务器
 *  - 在听:  红点脉动 + 外圈 ping —— 会话活着,麦开着
 *  - 收尾中: 紫点 1.8s 轻脉冲 —— 她的话轮闭合,等上行余量
 *  - 失败:  暗琥珀静点 + 按钮琥珀描边 —— 回到 Live,可再点
 *
 * 状态源与 `use-haru-voice` 的 `voice.state` 同一个,不存在两套真值。
 */

import { useI18n } from '@/lib/hooks/use-i18n';
import { cn } from '@/lib/utils/cn';
import type { HaruVoiceState } from '@/lib/pbl/v2/haru/voice-client';

const LIVE_STATES: ReadonlyArray<HaruVoiceState> = ['connecting', 'listening', 'draining'];

export function isVoiceLive(state: HaruVoiceState): boolean {
  return LIVE_STATES.includes(state);
}

/** 关键帧集中一处;组件实例渲染多份 <style> 也无害(浏览器按名去重)。 */
const KEYFRAMES = `
@keyframes openmaic-dot-breathe {
  0%, 100% { opacity: 0.3; transform: scale(0.75); }
  50% { opacity: 1; transform: scale(1.35); }
}
@keyframes openmaic-dot-glow {
  0%, 100% { opacity: 0.2; transform: scale(0.9); }
  50% { opacity: 0.7; transform: scale(2.2); }
}
@keyframes openmaic-btn-wash {
  0%, 100% { opacity: 0; }
  50% { opacity: 0.08; }
}
@keyframes openmaic-dot-connect {
  0%, 100% { opacity: 0.4; transform: scale(0.75); }
  50% { opacity: 1; transform: scale(1.45); }
}
@keyframes openmaic-dot-drain {
  0%, 100% { opacity: 0.55; transform: scale(0.9); }
  50% { opacity: 1; transform: scale(1.2); }
}
`;

interface DotPose {
  colorClass: string;
  animClass: string;
}

function dotPose(state: HaruVoiceState, failed: boolean): DotPose {
  if (state === 'connecting') {
    return {
      colorClass: 'bg-amber-400',
      animClass: 'animate-[openmaic-dot-connect_0.9s_ease-in-out_infinite]',
    };
  }
  if (state === 'draining') {
    return {
      colorClass: 'bg-violet-400',
      animClass: 'animate-[openmaic-dot-drain_1.8s_ease-in-out_infinite]',
    };
  }
  if (state === 'listening') {
    return { colorClass: 'bg-rose-400', animClass: '' };
  }
  if (failed) {
    return { colorClass: 'bg-amber-500/80', animClass: '' };
  }
  // 未开:整个按钮在呼吸——12px 亮白点 + 辉光 + 本体软光,三层同频。
  return {
    colorClass: 'bg-slate-200',
    animClass: 'animate-[openmaic-dot-breathe_2.4s_ease-in-out_infinite]',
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
  const idle = !live && !failed;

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
        'relative flex h-[38px] shrink-0 items-center gap-2 border-l border-white/[0.07] px-3 transition-colors duration-500',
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
      <style dangerouslySetInnerHTML={{ __html: KEYFRAMES }} />
      {idle && (
        // 余光学能感知的那一层:背景软光 2.4s 一轮。
        <span className="pointer-events-none absolute inset-0 animate-[openmaic-btn-wash_2.4s_ease-in-out_infinite] rounded-l-md bg-slate-200" />
      )}
      <span className="relative flex size-3 items-center justify-center">
        {state === 'listening' && (
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400 opacity-60" />
        )}
        {idle && (
          <span className="absolute inline-flex size-3 animate-[openmaic-dot-glow_2.4s_ease-in-out_infinite] rounded-full bg-slate-300/50 blur-[4px]" />
        )}
        <span
          className={cn(
            'relative inline-flex size-3 rounded-full',
            pose.colorClass,
            pose.animClass,
          )}
        />
      </span>
      <span className="text-[11px] font-semibold tracking-wide">{label}</span>
    </button>
  );
}
