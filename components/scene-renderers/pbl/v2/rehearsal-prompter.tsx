'use client';

/**
 * PBL v2 — 排练模式的提词器面板。语音对练进行中、模式非 off 时,挂在
 * 场景卡底部;许洁每落一条话,面板刷新为苏晚清下一句的发言支持。
 *
 * 两档:`cue` = 要点列表(提示不代笔),`script` = 可照读的台词块。
 * 折叠状态本地保存;生成失败显示「暂缺」而不是消失——答辩还在继续。
 */

import { useState } from 'react';
import { Lightbulb, ChevronUp, ChevronDown, Mic2 } from 'lucide-react';

import { useI18n } from '@/lib/hooks/use-i18n';
import type {
  RehearsalMode,
  RehearsalPrompterState,
} from '@/lib/pbl/v2/haru/use-rehearsal-prompter';

export function RehearsalPrompterPanel({
  mode,
  state,
}: {
  readonly mode: RehearsalMode;
  readonly state: RehearsalPrompterState;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(true);
  const isScript = mode === 'script';

  return (
    <div className="rounded-xl border border-violet-300/20 bg-popover/95 shadow-[0_12px_30px_rgba(6,16,34,0.30)]">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2 text-left"
      >
        {isScript ? (
          <Mic2 className="h-3.5 w-3.5 shrink-0 text-violet-300" />
        ) : (
          <Lightbulb className="h-3.5 w-3.5 shrink-0 text-violet-300" />
        )}
        <span className="min-w-0 flex-1 text-[11px] font-semibold text-foreground">
          {isScript ? t('pbl.v2.prompter.scriptTitle') : t('pbl.v2.prompter.cueTitle')}
        </span>
        {state.status === 'generating' && (
          <span className="text-[10px] text-violet-300/70">{t('pbl.v2.prompter.generating')}</span>
        )}
        {open ? (
          <ChevronUp className="h-3.5 w-3.5 text-violet-300/60" />
        ) : (
          <ChevronDown className="h-3.5 w-3.5 text-violet-300/60" />
        )}
      </button>
      {open && (
        <div className="space-y-2 px-3 pb-3">
          {state.status === 'ready' && !isScript && state.cues.length > 0 && (
            <ul className="space-y-1.5">
              {state.cues.map((cue, index) => (
                <li
                  key={index}
                  className="flex items-start gap-2 text-[12px] leading-snug text-foreground/90"
                >
                  <span className="mt-1.5 size-1 shrink-0 rounded-full bg-violet-400/70" />
                  <span>{cue}</span>
                </li>
              ))}
            </ul>
          )}
          {state.status === 'ready' && isScript && state.script && (
            <blockquote className="rounded-lg border-l-2 border-violet-400/60 bg-violet-500/10 px-3 py-2 text-[13px] leading-relaxed text-violet-50">
              {state.script}
            </blockquote>
          )}
          {state.status === 'generating' && (
            <p className="text-[11px] text-slate-400">{t('pbl.v2.prompter.generatingHint')}</p>
          )}
          {state.status === 'failed' && (
            <p className="text-[11px] text-slate-400">{t('pbl.v2.prompter.failed')}</p>
          )}
          {state.trigger && (
            <p className="truncate text-[10px] text-slate-500">
              {t('pbl.v2.prompter.triggeredBy', {
                text: state.trigger.slice(0, 40),
              })}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** 面板的挂载条件:模式非 off 且语音会话存活。 */
export function shouldShowPrompter(mode: RehearsalMode, voiceLive: boolean): boolean {
  return mode !== 'off' && voiceLive;
}
