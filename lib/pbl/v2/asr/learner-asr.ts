'use client';

/**
 * PBL v2 — 实时模式(举手)的学员侧转写。
 *
 * Haru 是端到端 speech-to-speech 模型:苏晚清的声音进模型上下文、被许洁
 * 「听见」,但 `Frame.text` 只有许洁自己的生成文本——她的话在 Haru 内部
 * 从不文本化。线程需要她的发言记录,于是转写通路加在 OpenMAIC 一侧:
 * 许洁听着她的同时,浏览器本地 ASR 并行转写,她的话作为普通线程消息落进
 * 时间线。
 *
 * Provider 可换:今天是浏览器内置识别(零服务器、今天就能用),120 的
 * percept-api 起来后换服务端转写——只改 `createLearnerAsr` 的工厂内部。
 *
 * 话轮边界:一段话 = 识别流里空档不超过 UTTERANCE_CLOSE_MS 的连续文本。
 * 空档超过它就是说完一段,交给 `onUtterance`;`stop()` 时半句照 flush,
 * 和许洁侧的收尾 flush 对称。
 */

export interface LearnerAsrOptions {
  /** BCP-47,跟随课程语言。 */
  lang: string;
  /** 一段闭合的学员发言——按语音直出的 ASR 原文,含语气词。 */
  onUtterance: (verbatim: string) => void;
}

export interface LearnerAsr {
  stop(): void;
}

/** 超过这个空档即视为一段话说完:比一次换气长,比一次思考短。 */
const UTTERANCE_CLOSE_MS = 2500;

/** Web Speech 的中文转写在汉字之间塞空格(「我 这 本 书」)——气泡里每个
 *  空格都是断行点,窄气泡里字被摊得像两端对齐。线程消息和书面整理都
 *  不该带着这串空格进气泡:汉字相邻的空格删掉,拉丁/数字两侧保留。 */
export function normalizeVerbatim(text: string): string {
  return text.replace(/([\u4e00-\u9fff])[ \u3000]+(?=[\u4e00-\u9fff])/g, '$1');
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: { transcript: string };
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: { length: number; [index: number]: SpeechRecognitionResultLike };
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
}

export function createLearnerAsr(options: LearnerAsrOptions): LearnerAsr | null {
  if (typeof window === 'undefined') return null;
  const globalRef = window as unknown as Record<string, unknown>;
  const Ctor = (globalRef.SpeechRecognition ?? globalRef.webkitSpeechRecognition) as
    | (new () => SpeechRecognitionLike)
    | undefined;
  if (!Ctor) return null;

  const recognition = new Ctor();
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.lang = options.lang;

  let stopped = false;
  let verbatim = '';
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const armTimer = () => {
    clearTimer();
    idleTimer = setTimeout(closeUtterance, UTTERANCE_CLOSE_MS);
  };

  const closeUtterance = () => {
    clearTimer();
    const text = normalizeVerbatim(verbatim).trim();
    verbatim = '';
    if (text) options.onUtterance(text);
  };

  recognition.onresult = (event) => {
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const result = event.results[i];
      // 只累积 final 段:interim 是同一句话的中间态,finalize 时会被
      // 同一 transcript 收编,拼进去就是重复。interim 只用来续命:
      // 流还在动 = 她还在说;流停了 2.5 秒 = 这段话说完了。
      if (result.isFinal) verbatim += result[0].transcript;
      armTimer();
    }
  };

  recognition.onerror = (event) => {
    if (stopped) return;
    // no-speech 是 Chrome 对安静房间的例行汇报;aborted 是自己 stop 的
    // 回声——都不算断流,重启反而抖。
    if (event.error === 'no-speech' || event.error === 'aborted') return;
    try {
      recognition.start();
    } catch {
      /* 已在运行 */
    }
  };

  recognition.onend = () => {
    if (stopped) {
      closeUtterance();
      return;
    }
    // Chrome 的连续识别会自己收尾(约一分钟一轮),重启接着听。
    try {
      recognition.start();
    } catch {
      /* 已在运行 */
    }
  };

  try {
    recognition.start();
  } catch {
    /* 重复 start */
  }
  armTimer();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearTimer();
      try {
        recognition.stop();
      } catch {
        /* 未在运行 */
      }
      closeUtterance(); // 半句照 flush,和语音会话的收尾对称
    },
  };
}
