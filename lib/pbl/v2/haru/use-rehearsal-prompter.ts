'use client';

/**
 * PBL v2 — 排练模式的提词器:许洁每落一条话,苏晚清下一句的发言支持。
 *
 * 两档,**提示不代笔**:
 *  - `cue`:最多 3 条「可以谈什么」的要点(定性方向 / 教材依据 / 实务
 *    材料),每条 ≤ 20 字——练的是组织自己的话
 *  - `script`:1-3 句可以直接照着读的台词——第一人称、资深责编口吻
 *
 * 触发信号与折条同源:`voice.utterances` 的新话轮(许洁的问题落地)。
 * 生成失败 = 面板显示「暂缺」,不阻塞答辩——提词器是扶手,不是拐杖。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type { HaruVoiceSession } from './use-haru-voice';
import type { PBLProjectV2 } from '../types';
import { setPrompterState, setRehearsalModeBroadcast } from './live-transcript-store';

export type RehearsalMode = 'off' | 'cue' | 'script';

/** 浏览器本地偏好,不进课程数据——和声线稳定开关同一层。 */
export const REHEARSAL_MODE_KEY = 'openmaic.pbl.rehearsalMode';
/** 设置弹窗写入后广播;场景舞台监听同步(无 prop 钻透)。 */
export const REHEARSAL_MODE_EVENT = 'openmaic:rehearsal-mode';

const REHEARSAL_MODES: readonly RehearsalMode[] = ['off', 'cue', 'script'];

export function readRehearsalMode(): RehearsalMode {
  try {
    const stored = window.localStorage.getItem(REHEARSAL_MODE_KEY);
    return REHEARSAL_MODES.includes(stored as RehearsalMode) ? (stored as RehearsalMode) : 'off';
  } catch {
    return 'off';
  }
}

export function writeRehearsalMode(mode: RehearsalMode): void {
  try {
    window.localStorage.setItem(REHEARSAL_MODE_KEY, mode);
  } catch {
    /* 隐私模式写不进:本次会话内照用内存值 */
  }
  // 模块级广播:输入框上方的提词条监听同步,不再靠 DOM 事件钻透。
  setRehearsalModeBroadcast(mode);
  window.dispatchEvent(new Event(REHEARSAL_MODE_EVENT));
}

export interface RehearsalPrompterState {
  status: 'idle' | 'generating' | 'ready' | 'failed';
  /** `cue` 档的要点行 */
  cues: string[];
  /** `script` 档的台词 */
  script: string;
  /** 触发这条提词的许洁发言(面板角标展示「因许洁:…」) */
  trigger: string;
}

const IDLE_STATE: RehearsalPrompterState = {
  status: 'idle',
  cues: [],
  script: '',
  trigger: '',
};

/** 提词行解析:一行一条,去空行去编号残留。路由与测试共用。 */
export function splitCueLines(raw: string): string[] {
  return raw
    .split('\n')
    .map((line) => line.replace(/^\s*(?:[-•*]|\d+[.、])\s*/, '').trim())
    .filter((line) => line !== '')
    .slice(0, 3);
}

export function useRehearsalPrompter(
  mode: RehearsalMode,
  voice: HaruVoiceSession,
  project: PBLProjectV2,
  active: boolean,
): RehearsalPrompterState {
  const [state, _setState] = useState<RehearsalPrompterState>(IDLE_STATE);
  // 每次 setState 同步写 store:输入框上方的提词条是同一份真值的
  // 第二个消费者,不必各自请求。
  const setState = useCallback(
    (next: RehearsalPrompterState | ((prev: RehearsalPrompterState) => RehearsalPrompterState)) => {
      _setState((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next;
        setPrompterState(resolved);
        return resolved;
      });
    },
    [],
  );
  const promptedRef = useRef(new Set<string>());
  // 连续两条话快速落地时,后到的 wins:代际号旧的响应作废。
  const generationRef = useRef(0);

  // 会话停 / 模式关:清架,下一场从零开始。
  useEffect(() => {
    if (mode === 'off' || !active) {
      promptedRef.current = new Set();
      generationRef.current += 1;
      setState(IDLE_STATE);
      setPrompterState(null);
    }
  }, [mode, active, setState]);

  useEffect(() => {
    if (mode === 'off' || !active) return;
    const fresh = voice.utterances.filter((u) => !promptedRef.current.has(u.id));
    if (fresh.length === 0) return;
    const latest = fresh[fresh.length - 1]!;
    for (const u of fresh) promptedRef.current.add(u.id);

    const generation = ++generationRef.current;
    setState({ status: 'generating', cues: [], script: '', trigger: latest.text });

    const learner = project.roles.find((role) => role.type === 'user');
    void (async () => {
      try {
        const response = await fetch('/api/pbl/v2/prompter', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode,
            trigger: latest.text,
            learnerRole: project.scenario?.learnerRole,
            learnerName: learner?.name,
          }),
        });
        if (generation !== generationRef.current) return; // 更新的话轮已接管
        if (!response.ok) {
          setState((prev) => ({ ...prev, status: 'failed' }));
          return;
        }
        const body = (await response.json().catch(() => null)) as {
          cues?: unknown;
          script?: unknown;
        } | null;
        if (generation !== generationRef.current) return;
        if (mode === 'cue') {
          const cues = Array.isArray(body?.cues)
            ? body.cues
                .filter((c): c is string => typeof c === 'string' && c.trim() !== '')
                .slice(0, 3)
            : [];
          setState({
            status: cues.length > 0 ? 'ready' : 'failed',
            cues,
            script: '',
            trigger: latest.text,
          });
        } else {
          const script = typeof body?.script === 'string' ? body.script.trim() : '';
          setState({ status: script ? 'ready' : 'failed', cues: [], script, trigger: latest.text });
        }
      } catch {
        if (generation === generationRef.current) {
          setState((prev) => ({ ...prev, status: 'failed' }));
        }
      }
    })();
    // `project` deliberately stays out of the dep array: the request reads
    // the project at call time; re-running on every project change would
    // re-prompt for the same landed utterances after a reload restores them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voice.utterances, mode, active]);

  return state;
}
