'use client';

/**
 * PBL v2 — 语音对练的 Live 按钮:状态与真实会话同步。
 *
 * 未开会话:`Live` + 麦克风图标(入口)。打开后按钮显示的就是会话的
 * 真实状态——连接中(琥珀)、LIVE 红点脉动(在听)、收尾中(紫,她的
 * 话轮闭合后等上行余量);连接失败回到 `Live`,琥珀描边提示再点一次。
 * 状态源与 `use-haru-voice` 的 `voice.state` 同一个,不存在两套真值。
 */

import { Mic } from 'lucide-react';

import { useI18n } from '@/lib/hooks/use-i18n';
import { cn } from '@/lib/utils/cn';
import type { HaruVoiceState } from '@/lib/pbl/v2/haru/voice-client';

const LIVE_STATES: ReadonlyArray<HaruVoiceState> = ['connecting', 'listening', 'draining'];

export function isVoiceLive(state: HaruVoiceState): boolean {
  return LIVE_STATES.includes(state);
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
        'flex h-[38px] shrink-0 items-center gap-1.5 border-l border-white/[0.07] px-3 transition-colors',
        live
          ? connecting
            ? 'bg-amber-500/15 text-amber-200'
            : draining
              ? 'bg-violet-500/15 text-violet-200'
              : 'bg-rose-500/20 text-rose-100'
          : error
            ? 'bg-[#101b32]/90 text-amber-200/90 ring-1 ring-inset ring-amber-400/30 hover:bg-[#16233f]/90'
            : 'bg-[#101b32]/90 text-white/75 hover:bg-[#16233f]/90 hover:text-white',
      )}
    >
      {live ? (
        <span className="relative flex size-2.5 items-center justify-center">
          {!connecting && !draining && (
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400 opacity-60" />
          )}
          <span
            className={cn(
              'relative inline-flex size-2 rounded-full',
              connecting ? 'bg-amber-400' : draining ? 'bg-violet-400' : 'bg-rose-400',
            )}
          />
        </span>
      ) : (
        <Mic className="h-4 w-4" />
      )}
      <span className="text-[11px] font-semibold tracking-wide">{label}</span>
    </button>
  );
}
