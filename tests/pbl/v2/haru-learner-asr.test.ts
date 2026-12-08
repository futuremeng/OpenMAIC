import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetLiveStores } from '@/lib/pbl/v2/haru/live-transcript-store';

import { createLearnerAsr, normalizeVerbatim } from '@/lib/pbl/v2/asr/learner-asr';
import { appendLearnerUtterances, polishLearnerMessage } from '@/lib/pbl/v2/haru/voice-utterances';
import type { PBLProjectV2 } from '@/lib/pbl/v2/types';
import { PBL_SIMULATOR_AGENT_ID } from '@/lib/pbl/v2/operations/kernel/progress';

// ---------------------------------------------------------------------------
// Fake Web Speech API
// ---------------------------------------------------------------------------

class FakeRecognition {
  static latest: FakeRecognition | null = null;
  continuous = false;
  interimResults = false;
  lang = '';
  startCount = 0;
  stopped = false;
  onresult: ((event: FakeResultEvent) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;

  start() {
    this.startCount += 1;
    FakeRecognition.latest = this;
  }
  stop() {
    this.stopped = true;
  }
  abort() {}

  emit(...segments: Array<{ text: string; isFinal: boolean }>) {
    const results = segments.map((s) => ({ isFinal: s.isFinal, 0: { transcript: s.text } }));
    this.onresult?.({
      resultIndex: 0,
      results: Object.assign(results, { length: results.length }),
    });
  }
}

interface FakeResultEvent {
  resultIndex: number;
  results: { length: number; [index: number]: { isFinal: boolean; 0: { transcript: string } } };
}

function withSpeechRecognition(): FakeRecognition {
  FakeRecognition.latest = null;
  (globalThis.window as unknown as Record<string, unknown>).webkitSpeechRecognition =
    FakeRecognition;
  return FakeRecognition as unknown as FakeRecognition;
}

beforeEach(() => {
  resetLiveStores();
  vi.useFakeTimers();
  (globalThis as Record<string, unknown>).window ??= {};
  withSpeechRecognition();
});

afterEach(() => {
  vi.useRealTimers();
  const w = globalThis.window as unknown as Record<string, unknown>;
  delete w.SpeechRecognition;
  delete w.webkitSpeechRecognition;
  FakeRecognition.latest = null;
});

describe('normalizeVerbatim', () => {
  it('strips spaces between CJK characters, keeps latin and digit spacing', () => {
    expect(normalizeVerbatim('我 这本书 是 精神 文化 产 品')).toBe('我这本书是精神文化产品');
    expect(normalizeVerbatim('出版学 2022 年版')).toBe('出版学 2022 年版');
    expect(normalizeVerbatim('Web 2.0 的 出版')).toBe('Web 2.0 的出版');
  });
});

describe('learner ASR (实时模式学员侧转写)', () => {
  it('closes an utterance normalized: ASR spacing never reaches the bubble', () => {
    const closed: string[] = [];
    createLearnerAsr({ lang: 'zh-CN', onUtterance: (t) => closed.push(t) });
    const rec = FakeRecognition.latest!;

    rec.emit({ text: '我 认为 这本 书 是 ', isFinal: true });
    vi.advanceTimersByTime(2600);
    expect(closed).toEqual(['我认为这本书是']);
  });

  it('closes an utterance on a 2.5 s silence gap, verbatim', () => {
    const closed: string[] = [];
    const asr = createLearnerAsr({ lang: 'zh-CN', onUtterance: (t) => closed.push(t) });
    const rec = FakeRecognition.latest!;
    expect(rec.continuous).toBe(true);
    expect(rec.lang).toBe('zh-CN');

    rec.emit({ text: '呃', isFinal: false });
    rec.emit({ text: '我认为是双效统一', isFinal: true });
    rec.emit({ text: '对', isFinal: true });
    vi.advanceTimersByTime(2400);
    expect(closed).toHaveLength(0); // still within the gap

    vi.advanceTimersByTime(200);
    expect(closed).toEqual(['我认为是双效统一对']); // interim never double-counted
  });

  it('a resumed stream after the gap starts a new utterance', () => {
    const closed: string[] = [];
    createLearnerAsr({ lang: 'zh-CN', onUtterance: (t) => closed.push(t) });
    const rec = FakeRecognition.latest!;

    rec.emit({ text: '第一段', isFinal: true });
    vi.advanceTimersByTime(2600);
    expect(closed).toEqual(['第一段']);

    rec.emit({ text: '第二段', isFinal: true });
    vi.advanceTimersByTime(2600);
    expect(closed).toEqual(['第一段', '第二段']);
  });

  it('stop() flushes the half utterance in flight', () => {
    const closed: string[] = [];
    const asr = createLearnerAsr({ lang: 'zh-CN', onUtterance: (t) => closed.push(t) });
    const rec = FakeRecognition.latest!;

    rec.emit({ text: '说到一半', isFinal: true });
    asr!.stop();
    expect(closed).toEqual(['说到一半']);
    expect(rec.stopped).toBe(true);
  });

  it('Chrome auto-end restarts listening; no-speech does not', () => {
    createLearnerAsr({ lang: 'zh-CN', onUtterance: () => undefined });
    const rec = FakeRecognition.latest!;
    const before = rec.startCount;

    rec.onerror?.({ error: 'no-speech' });
    expect(rec.startCount).toBe(before); // routine room noise: no restart

    rec.onend?.(); // Chrome's ~60 s self-end
    expect(rec.startCount).toBe(before + 1);
  });

  it('returns null where the Web Speech API is absent', () => {
    delete (globalThis.window as unknown as Record<string, unknown>).webkitSpeechRecognition;
    expect(createLearnerAsr({ lang: 'zh-CN', onUtterance: () => undefined })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Thread append + polish (dual text)
// ---------------------------------------------------------------------------

function projectWithThread(): PBLProjectV2 {
  return {
    threads: [
      {
        id: 'th_sim',
        agentId: PBL_SIMULATOR_AGENT_ID,
        messages: [],
      },
    ],
  } as unknown as PBLProjectV2;
}

describe('appendLearnerUtterances + polishLearnerMessage', () => {
  it('lands 苏晚清 closed utterance as an ordinary user message', () => {
    const project = appendLearnerUtterances(projectWithThread(), [
      { id: 'utt_1', text: '我认为社会效益在先', audio: new Uint8Array(), durationMs: 0 },
    ]);
    const messages = project.threads[0]!.messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: 'utt_1',
      roleType: 'user',
      agentId: PBL_SIMULATOR_AGENT_ID,
      content: '我认为社会效益在先',
      voiceUtteranceId: 'utt_1',
    });
  });

  it('polishLearnerMessage fills polishedContent by utterance id', () => {
    const project = appendLearnerUtterances(projectWithThread(), [
      { id: 'utt_1', text: '嗯我认为…双效统一', audio: new Uint8Array(), durationMs: 0 },
    ]);
    const polished = polishLearnerMessage(project, 'utt_1', '  我认为这本传记是双效统一的。  ');
    expect(polished.threads[0]!.messages[0]!.polishedContent).toBe('我认为这本传记是双效统一的。');
  });

  it('polishLearnerMessage is a no-op for unknown or already-polished ids', () => {
    const project = appendLearnerUtterances(projectWithThread(), [
      { id: 'utt_1', text: '原话', audio: new Uint8Array(), durationMs: 0 },
    ]);
    const unknown = polishLearnerMessage(project, 'utt_nope', '别处');
    expect(unknown).toBe(project);
    const once = polishLearnerMessage(project, 'utt_1', '书面一');
    const twice = polishLearnerMessage(once, 'utt_1', '书面二');
    expect(twice).toBe(once); // first polish wins; a late one never overwrites
    expect(twice.threads[0]!.messages[0]!.polishedContent).toBe('书面一');
  });

  it('empty polish text never lands', () => {
    const project = appendLearnerUtterances(projectWithThread(), [
      { id: 'utt_1', text: '原话', audio: new Uint8Array(), durationMs: 0 },
    ]);
    expect(polishLearnerMessage(project, 'utt_1', '   ')).toBe(project);
  });
});
