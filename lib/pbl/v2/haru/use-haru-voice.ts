'use client';

/**
 * PBL v2 — Haru voice session hook (browser side).
 *
 * The lifecycle glue between the two Haru seams: `POST /api/pbl/v2/haru/session`
 * (server.ts compiles the scenario character and returns a duplex `chatUrl`)
 * and `createHaruVoiceClient` (voice-client.ts runs the mic → speaker
 * conversation). One session per mount: starting replaces any live one, and
 * an unmount drains and closes it.
 *
 * Availability is a one-shot probe of `GET /api/pbl/v2/haru/status` — the
 * voice server is a deployment-level fact, not per-course state, so the UI
 * asks once per page load and hides the entry when the operator has not
 * pointed `HARU_SERVER_URL` at a running server.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { createLogger } from '@/lib/logger';

import type { PBLProjectV2 } from '../types';
import { trimmedPBLText } from '../readers';
import { createHaruVoiceClient, type HaruVoiceClient, type HaruVoiceState } from './voice-client';
import { capturedUtteranceId, type CapturedUtterance } from './voice-utterances';
import { stableVoiceSeed } from './haru-card';
import { appendLiveTranscript, clearLiveTranscript } from './live-transcript-store';
import { createLearnerAsr, type LearnerAsr } from '../asr/learner-asr';
import { transcribeLearnerUtterance } from '../asr/server-learner-asr';

const log = createLogger('PBL v2 Haru Voice Hook');

/** 声线稳定开关的存储键:'1' = 钉种子可复现(录课、示范);缺省/其他
 *  = 自然方差(每场状态不同)。浏览器本地偏好,不进课程数据。 */
export const HARU_VOICE_STABILITY_KEY = 'openmaic.haru.voiceStability';

/** 输入/输出设备选择:浏览器本地偏好,与声线稳定开关同层。
 *  省略 = 系统默认。设备枚举在设置弹窗打开时现查(标签需要
 *  麦克风权限已给过一次——开过一次语音对练就有)。 */
export const HARU_INPUT_DEVICE_KEY = 'openmaic.haru.inputDeviceId';
export const HARU_OUTPUT_DEVICE_KEY = 'openmaic.haru.outputDeviceId';

function readDeviceKey(key: string): string | undefined {
  try {
    const stored = window.localStorage.getItem(key);
    return stored === null || stored === '' ? undefined : stored;
  } catch {
    return undefined;
  }
}

export function readInputDeviceId(): string | undefined {
  return readDeviceKey(HARU_INPUT_DEVICE_KEY);
}

export function writeInputDeviceId(deviceId: string | undefined): void {
  try {
    if (deviceId) window.localStorage.setItem(HARU_INPUT_DEVICE_KEY, deviceId);
    else window.localStorage.removeItem(HARU_INPUT_DEVICE_KEY);
  } catch {
    /* 隐私模式:本次会话内照用内存值 */
  }
}

export function readOutputDeviceId(): string | undefined {
  return readDeviceKey(HARU_OUTPUT_DEVICE_KEY);
}

export function writeOutputDeviceId(deviceId: string | undefined): void {
  try {
    if (deviceId) window.localStorage.setItem(HARU_OUTPUT_DEVICE_KEY, deviceId);
    else window.localStorage.removeItem(HARU_OUTPUT_DEVICE_KEY);
  } catch {
    /* 同上 */
  }
}

export function readVoiceStability(): boolean {
  try {
    return window.localStorage.getItem(HARU_VOICE_STABILITY_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeVoiceStability(stable: boolean): void {
  try {
    window.localStorage.setItem(HARU_VOICE_STABILITY_KEY, stable ? '1' : '0');
  } catch {
    /* 隐私模式下写不进:本次会话内照用内存值 */
  }
}

/** The subset of `/api/pbl/v2/haru/status` the entry gate reads. */
interface HaruStatusResponse {
  success?: boolean;
  configured?: boolean;
  reachable?: boolean;
  ready?: boolean;
}

/** One-shot: is a reachable, configured Haru server there to talk to? */
export function useHaruVoiceAvailability(): { available: boolean } {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch('/api/pbl/v2/haru/status');
        const body = (await response.json()) as HaruStatusResponse;
        if (!cancelled) setAvailable(body.configured === true && body.reachable === true);
      } catch {
        // A status probe that fails hides the entry — the voice mode is
        // additive, and a broken probe must not block the text scene.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  return { available };
}

/** The current beat's private objective: the first not-done microtask of the
 *  stage milestone that carries one — the same beat the text Simulator would
 *  be voicing right now. */
function currentBeatObjective(project: PBLProjectV2): string | undefined {
  const active = project.milestones.find((m) => m.status === 'active');
  if (!active) return undefined;
  return active.microtasks?.find(
    (t) =>
      t.status !== 'completed' &&
      t.status !== 'skipped' &&
      trimmedPBLText(t.characterObjective) !== '',
  )?.characterObjective;
}

export interface HaruVoiceSession {
  state: HaruVoiceState;
  /** Model turns in order — each the transcript plus its buffered audio,
   *  shown as the scene's live captions with a per-utterance replay. */
  utterances: CapturedUtterance[];
  /** 实时模式的学员一侧:苏晚清的闭合话轮(ASR 原文)——Haru 内部不
   *  文本化学习者的语音,这份转写来自浏览器旁路 ASR。 */
  learnerUtterances: CapturedUtterance[];
  /** The last failure, human-readable, or null. */
  error: string | null;
  /** True when Haru rejected the rendered card for length (422): the UI's cue
   *  to shorten the character's persona in the settings dialog. */
  tooLong: boolean;
  start: (project: PBLProjectV2) => Promise<void>;
  stop: () => Promise<void>;
  /** Replay one buffered utterance's audio; a no-op when it arrived
   *  text-only or the client is gone. */
  replay: (utterance: CapturedUtterance) => void;
}

export function useHaruVoice(): HaruVoiceSession {
  const [state, setState] = useState<HaruVoiceState>('idle');
  const [utterances, setUtterances] = useState<CapturedUtterance[]>([]);
  const [learnerUtterances, setLearnerUtterances] = useState<CapturedUtterance[]>([]);
  const asrRef = useRef<LearnerAsr | null>(null);
  // 服务端转写落地顺序化:转写是异步的(一段 1-2 s),不排队就会
  // 插队——后说的话先落条。链式 then 保证线程消息按说话顺序到。
  const learnerLandingRef = useRef<Promise<void>>(Promise.resolve());
  const [error, setError] = useState<string | null>(null);
  const [tooLong, setTooLong] = useState(false);
  const clientRef = useRef<HaruVoiceClient | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Unmount drains and closes the live session, mirroring a Stop press.
      asrRef.current?.stop();
      asrRef.current = null;
      void clientRef.current?.stop();
    };
  }, []);

  const start = useCallback(async (project: PBLProjectV2) => {
    const character = project.scenario?.characters?.[0];
    if (!character) return;
    // A start replaces any live session.
    await clientRef.current?.stop().catch(() => undefined);
    clientRef.current = null;
    setUtterances([]);
    setLearnerUtterances([]);
    learnerLandingRef.current = Promise.resolve();
    clearLiveTranscript();
    asrRef.current?.stop();
    asrRef.current = null;
    setError(null);
    setTooLong(false);
    // 建会话的 POST 在服务端要跑 2.7–9 s 的 prompt——这段时间按钮
    // 必须已经在「连接中」而不是停在呼吸态;WebSocket 握手只是
    // 后半程。点下去到听见许洁开口,中间没有「什么都不像」的窗口。
    setState('connecting');

    // The learner is the 'user'-typed role; its name is what the card calls
    // them (`other_name`).
    const learner = project.roles.find((role) => role.type === 'user');
    let response: Response;
    try {
      response = await fetch('/api/pbl/v2/haru/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          character,
          learnerRole: project.scenario?.learnerRole,
          learnerName: learner?.name,
          beatObjective: currentBeatObjective(project),
          language: project.language,
          // A course may pin a real voice for its scenario character (a
          // recorded lecture clip uploaded via reference_audio); without it
          // the language's built-in reference starts the session.
          referenceAudioId: (character as { referenceAudioId?: unknown }).referenceAudioId,
          // 声线稳定:开关打开时钉住课程派生的种子——同一人设 + 同一
          // 论证目标 = 可复现的演绎;默认不开,保留真人主持人的方差。
          // 角色 id 是课程派生的稳定标识(标题会被改名)。
          seed: readVoiceStability() ? stableVoiceSeed(character.id) : undefined,
        }),
      });
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
        // 失败要退出连接脉冲——按钮回到呼吸态(带琥珀描边),不是卡住。
        setState('idle');
      }
      return;
    }
    const body = (await response.json().catch(() => null)) as {
      success?: boolean;
      chatUrl?: string;
      error?: string;
      errorCode?: string;
    } | null;
    if (!mountedRef.current) return;
    if (!response.ok || !body?.success || !body.chatUrl) {
      if (body?.errorCode === 'HARU_PROMPT_TOO_LONG') setTooLong(true);
      if (mountedRef.current) {
        setError(body?.error ?? 'The Haru voice session could not start.');
        setState('idle');
      }
      return;
    }
    const client = createHaruVoiceClient({
      chatUrl: body.chatUrl,
      inputDeviceId: readInputDeviceId(),
      outputDeviceId: readOutputDeviceId(),
      onStateChange: (next) => {
        if (mountedRef.current) setState(next);
      },
      onUtterance: (utterance) => {
        // The chat timeline shelves audio by this id; the hook only holds
        // the captured record the scenario stage folds into the thread.
        if (mountedRef.current) {
          setUtterances((prev) => [...prev, { id: capturedUtteranceId(), ...utterance }]);
          // 话轮落地:增量文本使命完成,清场——预览是表演,
          // 记录由落地的那条消息承担。
          clearLiveTranscript();
        }
      },
      onTranscript: (text) => {
        // 许洁生成中的逐段文本:写进模块级预览店,聊天区以
        // 许洁的流式气泡渲染——她的 prompt 要跑 2.7-9 s,
        // 没这段文本页面就是死寂。
        appendLiveTranscript(text);
      },
      onError: (message) => {
        log.warn(message);
        if (mountedRef.current) setError(message);
      },
    });
    clientRef.current = client;
    // 学员侧转写旁路:Haru 只听不写苏晚清的话,浏览器本地 ASR 并行
    // 把她的话文本化——两条通路共用同一路麦克风。
    asrRef.current = createLearnerAsr({
      lang: project.language?.startsWith('zh') ? 'zh-CN' : (project.language ?? 'zh-CN'),
      onUtterance: (verbatim) => {
        if (!mountedRef.current) return;
        // 和许洁侧重播对称:ASR 闭合话轮的同一时刻拉走客户端缓存的
        // 上行音频——她的话有文字也有声音。空手时音频为空,文本仍是
        // 记录;scenario-stage 把字节上架后气泡才出重播按钮。
        const taken = clientRef.current?.takeLearnerUtteranceAudio() ?? null;
        // 成条文本优先走 130 的 asr-zh(同一把嗓子,识别质量不是
        // 浏览器内置识别能比的);转写挂了降级 Web Speech 原文——
        // 记录不因转写通路缺位而停。排队保顺序。
        learnerLandingRef.current = learnerLandingRef.current.then(async () => {
          if (!mountedRef.current) return;
          let text = verbatim;
          if (taken && taken.audio.byteLength > 0) {
            const server = await transcribeLearnerUtterance(taken.audio);
            if (server) text = server;
          }
          setLearnerUtterances((prev) => [
            ...prev,
            {
              id: capturedUtteranceId(),
              text,
              audio: taken?.audio ?? new Uint8Array(),
              durationMs: taken?.durationMs ?? 0,
            },
          ]);
        });
      },
    });
    try {
      await client.start();
    } catch {
      // start() already reported via onStateChange/onError.
    }
  }, []);

  const stop = useCallback(async () => {
    asrRef.current?.stop();
    asrRef.current = null;
    await clientRef.current?.stop();
  }, []);

  const replay = useCallback((utterance: CapturedUtterance) => {
    clientRef.current?.replay(utterance.audio);
  }, []);

  return { state, utterances, learnerUtterances, error, tooLong, start, stop, replay };
}
