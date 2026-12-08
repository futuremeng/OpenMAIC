'use client';

/**
 * PBL v2 — 输入框上方的提词条(卡拉OK 歌词式)。
 *
 * 三个状态,一个位置(用户输入框正上方):
 *  - **off**:「没有头绪?右侧面板里有这一幕的目标和提示。」+ 打开按钮
 *  - **cue**:≤ 3 条要点,提示不代笔——练的是组织自己的话
 *  - **script**:1-3 句可以直接照着读的台词——第一人称、资深责编口吻
 *
 * 提词器是扶手,不是拐杖:生成失败显示「暂缺」,不阻塞答辩。
 * 数据源是模块级 store(场景舞台的 useRehearsalPrompter 写),
 * 这里只读——两个组件隔着 workspace,一份真值不值得钻两层 prop。
 */

import { useI18n } from '@/lib/hooks/use-i18n';
import { useSyncExternalStore } from 'react';
import { Lightbulb, Mic2, Settings2 } from 'lucide-react';

import { cn } from '@/lib/utils/cn';
import {
  getRehearsalModeBroadcast,
  getPrompterState,
  subscribeRehearsalMode,
  subscribePrompterState,
} from '@/lib/pbl/v2/haru/live-transcript-store';
import type { RehearsalMode } from '@/lib/pbl/v2/haru/use-rehearsal-prompter';
import { writeRehearsalMode } from '@/lib/pbl/v2/haru/use-rehearsal-prompter';

export function PrompterStrip() {
  const { t } = useI18n();
  const mode = useSyncExternalStore(
    subscribeRehearsalMode,
    getRehearsalModeBroadcast,
    getRehearsalModeBroadcast,
  );
  const prompter = useSyncExternalStore(subscribePrompterState, getPrompterState, getPrompterState);

  const isOff = mode === 'off';

  return (
    <div
      className={cn(
        'mb-2 rounded-xl border px-3 py-2',
        isOff
          ? 'border-cyan-100/[0.11] bg-slate-700/[0.18]'
          : 'border-violet-300/20 bg-[#141126]/95 shadow-[0_8px_24px_rgba(6,16,34,0.24)]',
      )}
    >
      {isOff ? (
        <OffStrip
          onOpen={() => writeRehearsalMode('cue')}
          label={t('pbl.v2.prompter.offLabel')}
          hint={t('pbl.v2.prompter.offHint')}
        />
      ) : (
        <ModeStrip mode={mode} prompter={prompter} onSwitch={writeRehearsalMode} />
      )}
    </div>
  );
}

function OffStrip({
  onOpen,
  label,
  hint,
}: {
  readonly onOpen: () => void;
  readonly label: string;
  readonly hint: string;
}) {
  return (
    <div className="flex items-center gap-2">
      <Lightbulb className="h-3.5 w-3.5 shrink-0 text-violet-200/70" />
      <span className="min-w-0 flex-1 text-[11px] leading-snug text-muted-foreground/80">
        {hint}
      </span>
      <button
        type="button"
        onClick={onOpen}
        className="flex shrink-0 items-center gap-1 rounded-md border border-violet-300/30 bg-violet-500/10 px-2 py-1 text-[10px] font-medium text-violet-200 transition-colors hover:bg-violet-500/20"
      >
        <Settings2 className="h-3 w-3" />
        {label}
      </button>
    </div>
  );
}

function ModeStrip({
  mode,
  prompter,
  onSwitch,
}: {
  readonly mode: RehearsalMode;
  readonly prompter: ReturnType<typeof getPrompterState>;
  readonly onSwitch: (mode: RehearsalMode) => void;
}) {
  const { t } = useI18n();
  const isScript = mode === 'script';
  const status = prompter?.status ?? 'idle';

  return (
    <div>
      {/* 标题行:图标 + 模式名 + 切换按钮 */}
      <div className="mb-1.5 flex items-center gap-2">
        {isScript ? (
          <Mic2 className="h-3.5 w-3.5 shrink-0 text-violet-300" />
        ) : (
          <Lightbulb className="h-3.5 w-3.5 shrink-0 text-violet-300" />
        )}
        <span className="min-w-0 flex-1 text-[11px] font-semibold text-violet-200">
          {isScript ? t('pbl.v2.prompter.scriptTitle') : t('pbl.v2.prompter.cueTitle')}
        </span>
        <ModeSwitch mode={mode} onSwitch={onSwitch} />
      </div>

      {/* 内容区 */}
      {status === 'generating' && (
        <p className="text-[11px] text-slate-400">{t('pbl.v2.prompter.generatingHint')}</p>
      )}
      {status === 'ready' && !isScript && prompter && prompter.cues.length > 0 && (
        <ul className="space-y-1">
          {prompter.cues.map((cue, index) => (
            <li
              key={index}
              className="flex items-start gap-2 text-[12px] leading-snug text-slate-200"
            >
              <span className="mt-1.5 size-1 shrink-0 rounded-full bg-violet-400/70" />
              <span>{cue}</span>
            </li>
          ))}
        </ul>
      )}
      {status === 'ready' && isScript && prompter && prompter.script && (
        <blockquote className="rounded-lg border-l-2 border-violet-400/60 bg-violet-500/10 px-3 py-1.5 text-[13px] leading-relaxed text-violet-50">
          {prompter.script}
        </blockquote>
      )}
      {status === 'failed' && (
        <p className="text-[11px] text-slate-400">{t('pbl.v2.prompter.failed')}</p>
      )}
      {status === 'idle' && !prompter && (
        <p className="text-[11px] text-slate-500">{t('pbl.v2.prompter.idleHint')}</p>
      )}
      {prompter?.trigger && (
        <p className="mt-1 truncate text-[10px] text-slate-500">
          {t('pbl.v2.prompter.triggeredBy', { text: prompter.trigger.slice(0, 40) })}
        </p>
      )}
    </div>
  );
}

function ModeSwitch({
  mode,
  onSwitch,
}: {
  readonly mode: RehearsalMode;
  readonly onSwitch: (mode: RehearsalMode) => void;
}) {
  const { t } = useI18n();
  const options: { value: RehearsalMode; label: string }[] = [
    { value: 'off', label: t('pbl.v2.rehearsal.Off') },
    { value: 'cue', label: t('pbl.v2.rehearsal.Cue') },
    { value: 'script', label: t('pbl.v2.rehearsal.Script') },
  ];
  return (
    <div className="flex items-center gap-0.5 rounded-md border border-violet-300/20 bg-slate-700/30 p-0.5">
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          onClick={() => onSwitch(opt.value)}
          aria-pressed={mode === opt.value}
          className={cn(
            'rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors',
            mode === opt.value
              ? 'bg-violet-500/30 text-violet-100'
              : 'text-violet-300/60 hover:text-violet-200',
          )}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}
