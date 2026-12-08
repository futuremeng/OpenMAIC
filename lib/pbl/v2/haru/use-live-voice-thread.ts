'use client';

/**
 * PBL v2 — 实时模式的话轮折条:把 `useHaruVoice` 捕获的两条流折进
 * simulator 线程,让共享组件(scenario-stage)只付一行调用的侵入。
 *
 * 两条流对称:许洁的话轮(Haru 下行 + 生成文本)和苏晚清的话轮(浏览器
 * ASR 转写 + 上行音频)。每一段新捕获的话轮上架音频、折进线程一次,
 * 之后完全走时间线的既有渲染——语音只是发声方式,不是新形态。
 *
 * 已上架的 id 记在 ref 里,重渲染/重挂载不会双写;`project` 不进依赖
 * 数组——折条读调用时刻的最新 project,每次 project 变化都重跑会让
 * reload 恢复的旧话轮再折一遍。
 */

import { useCallback, useEffect, useRef } from 'react';

import type { HaruVoiceSession } from './use-haru-voice';
import {
  appendLearnerUtterances,
  appendVoiceUtterances,
  polishLearnerMessage,
  rememberUtteranceAudio,
  speakableUtterances,
} from './voice-utterances';
import type { PBLProjectV2 } from '../types';

export function useLiveVoiceThread(
  voice: HaruVoiceSession,
  project: PBLProjectV2,
  onProjectChange?: (next: PBLProjectV2) => void,
): void {
  const shelvedRef = useRef(new Set<string>());
  const learnerShelvedRef = useRef(new Set<string>());
  // 异步整理回来时可能已过了几秒——许洁又说了几句。读 ref 拿最新
  // project,而不是闭包里那份陈的。
  const projectRef = useRef(project);
  projectRef.current = project;

  const polishLearnerUtterance = useCallback(
    async (utteranceId: string, verbatim: string) => {
      try {
        const response = await fetch('/api/pbl/v2/polish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: verbatim }),
        });
        if (!response.ok || !onProjectChange) return;
        const body = (await response.json().catch(() => null)) as { text?: unknown } | null;
        if (typeof body?.text !== 'string' || !onProjectChange) return;
        onProjectChange(polishLearnerMessage(projectRef.current, utteranceId, body.text));
      } catch {
        /* 整理失败只是少一个书面版按钮,原文仍在 */
      }
    },
    [onProjectChange],
  );

  useEffect(() => {
    if (!onProjectChange) return;
    const fresh = voice.utterances.filter((u) => !shelvedRef.current.has(u.id));
    if (fresh.length === 0) return;
    for (const u of fresh) {
      shelvedRef.current.add(u.id);
      rememberUtteranceAudio(u.id, u.audio, u.durationMs);
    }
    onProjectChange(appendVoiceUtterances(project, fresh));
    // `project` deliberately stays out of the dep array — see the header.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voice.utterances, onProjectChange]);

  useEffect(() => {
    if (!onProjectChange) return;
    const fresh = voice.learnerUtterances.filter((u) => !learnerShelvedRef.current.has(u.id));
    if (fresh.length === 0) return;
    for (const u of fresh) {
      learnerShelvedRef.current.add(u.id);
      // 空转写不成条:标进已架但不上架——ASR 没听到话的发言不进
      // 时间线,也就不再给「整理」机会产出「(整理后: 无)」这类气泡。
      rememberUtteranceAudio(u.id, u.audio, u.durationMs); // 空音频 no-op;上行缓存到位才有声
    }
    const speakable = speakableUtterances(fresh);
    if (speakable.length > 0) {
      onProjectChange(appendLearnerUtterances(project, speakable));
    }
    // 整理只送有分量的转写:「嗯」「哦」这类短音不劳 LLM,原文即记录。
    for (const u of speakable) {
      if (u.text.replace(/\s/g, '').length >= 4) void polishLearnerUtterance(u.id, u.text);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voice.learnerUtterances, onProjectChange]);
}
