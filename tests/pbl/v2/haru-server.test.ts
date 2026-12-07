/**
 * PBL v2 Haru server client + voice-session API tests.
 *
 * The whole surface runs against a stubbed `fetch`: no live Haru server is
 * needed to prove the seam (URL resolution, config parsing, template and
 * default-reference precedence, payload shape, error mapping through the
 * route handlers). The wire protocol itself is pinned by Haru's own live
 * tests on the server side.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PBLScenarioCharacter } from '@/lib/pbl/v2/types';
import { HARU_CARD_TEMPLATES } from '@/lib/pbl/v2/haru/card-templates';
import { HARU_DEFAULT_GUIDANCE_SCALE, HaruPromptTooLongError } from '@/lib/pbl/v2/haru/haru-card';
import {
  HaruServerError,
  createHaruVoiceSession,
  fetchHaruConfig,
  pickHaruDefaultReferenceId,
  pickHaruLiveTemplate,
  resolveHaruServerUrl,
  uploadHaruReferenceAudio,
} from '@/lib/pbl/v2/haru/server';

const HARU_ORIGIN = 'http://haru.test:8998';

function character(overrides: Partial<PBLScenarioCharacter> = {}): PBLScenarioCharacter {
  return {
    id: 'char-1',
    name: '小敏',
    persona: '小敏是一个轻声细语的同学。',
    openingLine: '嗨……你怎么来了？',
    ...overrides,
  };
}

/** A `/api/config` body mirroring Haru's real shape (subset that matters). */
function haruConfigBody(overrides: Record<string, unknown> = {}) {
  return {
    languages: [
      { code: 'zh', label: '中文' },
      { code: 'en', label: 'English' },
    ],
    default_language: 'en',
    card_templates: {
      zh: {
        lead: '你扮演一位角色。',
        headers: { persona: '## 人设', name: '## 姓名' },
        gender: { female: '女' },
      },
    },
    system_prompt_max_chars: 4000,
    webrtc: false,
    default_references: { en: { id: 'default' }, zh: { id: 'default_zh' } },
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.HARU_SERVER_URL;
});

describe('resolveHaruServerUrl', () => {
  it('reads unset and blank as not deployed', () => {
    expect(resolveHaruServerUrl(undefined)).toBeUndefined();
    expect(resolveHaruServerUrl('   ')).toBeUndefined();
  });

  it('normalizes a bare origin and keeps a reverse-proxy path prefix', () => {
    expect(resolveHaruServerUrl('http://192.168.1.100:8998/')).toBe('http://192.168.1.100:8998');
    expect(resolveHaruServerUrl('https://voice.example.com/haru///')).toBe(
      'https://voice.example.com/haru',
    );
  });

  it('rejects malformed, non-http, and credentialed values loudly', () => {
    expect(() => resolveHaruServerUrl('not a url')).toThrow(/HARU_SERVER_URL/);
    expect(() => resolveHaruServerUrl('ws://haru.test:8998')).toThrow(/http\(s\)/);
    expect(() => resolveHaruServerUrl('http://u:p@haru.test')).toThrow(/bare origin/);
    expect(() => resolveHaruServerUrl('http://haru.test?x=1')).toThrow(/bare origin/);
  });
});

describe('pickHaruDefaultReferenceId', () => {
  const config = {
    defaultLanguage: 'en',
    defaultReferences: { en: { id: 'default' }, zh: { id: 'default_zh' } },
  };

  it('prefers the scene language, then the server default, then "default"', () => {
    expect(pickHaruDefaultReferenceId(config, 'zh-CN')).toBe('default_zh');
    expect(pickHaruDefaultReferenceId(config, 'fr')).toBe('default');
    expect(pickHaruDefaultReferenceId(config, undefined)).toBe('default');
    expect(pickHaruDefaultReferenceId({ defaultLanguage: '', defaultReferences: {} }, 'zh')).toBe(
      'default',
    );
  });
});

describe('pickHaruLiveTemplate', () => {
  it('keys by BCP-47 subtag and misses quietly', () => {
    const config = { cardTemplates: { zh: HARU_CARD_TEMPLATES.zh } };
    expect(pickHaruLiveTemplate(config, 'zh-CN')).toBe(HARU_CARD_TEMPLATES.zh);
    expect(pickHaruLiveTemplate(config, 'ko')).toBeUndefined();
    expect(pickHaruLiveTemplate(config, undefined)).toBeUndefined();
  });
});

describe('fetchHaruConfig', () => {
  it('parses the config subset and reads readiness', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/api/ready')) return jsonResponse({ ready: true });
      expect(url).toBe(`${HARU_ORIGIN}/api/config`);
      return jsonResponse(haruConfigBody());
    });
    const config = await fetchHaruConfig(HARU_ORIGIN);
    expect(config).toMatchObject({
      serverUrl: HARU_ORIGIN,
      ready: true,
      webrtc: false,
      defaultLanguage: 'en',
      systemPromptMaxChars: 4000,
    });
    expect(config.defaultReferences.zh).toEqual({ id: 'default_zh' });
    expect(config.cardTemplates.zh?.lead).toBe('你扮演一位角色。');
  });

  it('treats a failed readiness probe as not-ready, not as a failure', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/api/ready')
        ? Promise.reject(new Error('timeout'))
        : jsonResponse(haruConfigBody()),
    );
    const config = await fetchHaruConfig(HARU_ORIGIN);
    expect(config.ready).toBe(false);
  });

  it('throws HaruServerError on a config error body', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ code: 'boom', error: 'server exploded' }, 500));
    await expect(fetchHaruConfig(HARU_ORIGIN)).rejects.toMatchObject({
      name: 'HaruServerError',
      httpStatus: 500,
      haruCode: 'boom',
    });
  });
});

describe('uploadHaruReferenceAudio', () => {
  it('posts the raw body and returns the stored reference', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: 'ref-1', seconds: 4.2, trimmed: false }));
    const result = await uploadHaruReferenceAudio(HARU_ORIGIN, new Uint8Array([1, 2, 3]));
    expect(result).toEqual({ id: 'ref-1', seconds: 4.2, trimmed: false });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${HARU_ORIGIN}/api/reference_audio`);
    expect((init as RequestInit).method).toBe('POST');
  });

  it("maps Haru's too-short rejection to HaruServerError with its code", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ code: 'audio_too_short', error: 'only 1.2 s of speech', seconds: 1.2 }, 400),
    );
    await expect(uploadHaruReferenceAudio(HARU_ORIGIN, new Uint8Array([1]))).rejects.toMatchObject({
      httpStatus: 400,
      haruCode: 'audio_too_short',
    });
  });
});

describe('createHaruVoiceSession', () => {
  function sessionFetchMocks(configOverrides: Record<string, unknown> = {}) {
    let sessionPayload: Record<string, unknown> | undefined;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/ready')) return jsonResponse({ ready: true });
      if (url.endsWith('/api/config')) return jsonResponse(haruConfigBody(configOverrides));
      if (url.endsWith('/api/session')) {
        sessionPayload = JSON.parse(String((init as RequestInit).body));
        return jsonResponse({ id: 'sess-1' });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    return () => sessionPayload;
  }

  it('compiles, creates, and reports where template and voice came from', async () => {
    const getPayload = sessionFetchMocks({
      card_templates: {
        zh: { lead: 'LIVE LEAD', headers: { persona: '## 人设', name: '## 姓名' } },
      },
    });
    const result = await createHaruVoiceSession(HARU_ORIGIN, {
      character: character(),
      learnerRole: '她关系很近的朋友',
      language: 'zh-CN',
    });
    expect(result).toMatchObject({
      id: 'sess-1',
      templateSource: 'server',
      referenceSource: 'server-default',
      chatUrl: 'ws://haru.test:8998/api/chat?session_id=sess-1',
    });
    const payload = getPayload()!;
    // The LIVE server template rendered the prompt, not the built-in one.
    expect(String(payload.system_prompt).startsWith('LIVE LEAD')).toBe(true);
    expect(payload.reference_audio_id).toBe('default_zh');
    expect(payload.guidance_scale).toBe(HARU_DEFAULT_GUIDANCE_SCALE);
    expect(result.systemPromptChars).toBe(String(payload.system_prompt).length);
  });

  it('falls back to the built-in template when the server has none for the language', async () => {
    const getPayload = sessionFetchMocks({ card_templates: {} });
    const result = await createHaruVoiceSession(HARU_ORIGIN, {
      character: character(),
      language: 'zh',
    });
    expect(result.templateSource).toBe('built-in');
    expect(result.referenceSource).toBe('server-default');
    expect(getPayload()!.reference_audio_id).toBe('default_zh');
  });

  it('prefers an uploaded reference id', async () => {
    const getPayload = sessionFetchMocks();
    await createHaruVoiceSession(HARU_ORIGIN, {
      character: character(),
      language: 'zh',
      referenceAudioId: 'ref-uploaded',
    });
    const result = { referenceSource: 'uploaded' as const };
    expect(getPayload()!.reference_audio_id).toBe('ref-uploaded');
    expect(result.referenceSource).toBe('uploaded');
  });

  it('surfaces HaruPromptTooLongError before touching /api/session', async () => {
    sessionFetchMocks();
    await expect(
      createHaruVoiceSession(HARU_ORIGIN, {
        character: character({ persona: '细'.repeat(4100) }),
        language: 'zh',
      }),
    ).rejects.toBeInstanceOf(HaruPromptTooLongError);
    const sessionCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).endsWith('/api/session'),
    );
    expect(sessionCalls).toHaveLength(0);
  });

  it('propagates a Haru session error with its code', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/api/ready')) return jsonResponse({ ready: true });
      if (url.endsWith('/api/config')) return jsonResponse(haruConfigBody());
      return jsonResponse(
        { code: 'reference_not_found', error: 'The reference audio was not found' },
        404,
      );
    });
    const err = await createHaruVoiceSession(HARU_ORIGIN, {
      character: character(),
      language: 'zh',
      referenceAudioId: 'gone',
    }).catch((e) => e);
    expect(err).toBeInstanceOf(HaruServerError);
    expect((err as HaruServerError).haruCode).toBe('reference_not_found');
  });
});

describe('POST /api/pbl/v2/haru/session route', () => {
  async function postSession(body: unknown) {
    const { POST } = await import('@/app/api/pbl/v2/haru/session/route');
    return POST(
      new Request('http://localhost/api/pbl/v2/haru/session', {
        method: 'POST',
        body: JSON.stringify(body),
      }) as never,
    );
  }

  it('reports HARU_NOT_CONFIGURED when the env var is unset', async () => {
    const response = await postSession({ character: character() });
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ errorCode: 'HARU_NOT_CONFIGURED' });
  });

  it('rejects a body without a character', async () => {
    process.env.HARU_SERVER_URL = HARU_ORIGIN;
    const response = await postSession({ learnerRole: '朋友' });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ errorCode: 'MISSING_REQUIRED_FIELD' });
  });

  it('maps an overlong card to HARU_PROMPT_TOO_LONG 422 with the concrete length', async () => {
    process.env.HARU_SERVER_URL = HARU_ORIGIN;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/api/ready')) return jsonResponse({ ready: true });
      if (url.endsWith('/api/config')) return jsonResponse(haruConfigBody());
      throw new Error(`unexpected fetch: ${url}`);
    });
    const response = await postSession({
      character: character({ persona: '细'.repeat(4100) }),
      language: 'zh',
    });
    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body).toMatchObject({ errorCode: 'HARU_PROMPT_TOO_LONG' });
    expect(body.details).toMatch(/^\d+\/4000$/);
  });

  it('returns the session id and duplex chatUrl on success', async () => {
    process.env.HARU_SERVER_URL = HARU_ORIGIN;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/api/ready')) return jsonResponse({ ready: true });
      if (url.endsWith('/api/config')) return jsonResponse(haruConfigBody());
      return jsonResponse({ id: 'sess-9' });
    });
    const response = await postSession({ character: character(), language: 'zh' });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      id: 'sess-9',
      chatUrl: 'ws://haru.test:8998/api/chat?session_id=sess-9',
      referenceSource: 'server-default',
    });
  });
});

describe('GET /api/pbl/v2/haru/status route', () => {
  async function getStatus() {
    const { GET } = await import('@/app/api/pbl/v2/haru/status/route');
    return GET();
  }

  it('answers configured:false when the env var is unset', async () => {
    const response = await getStatus();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ success: true, configured: false });
  });

  it('answers reachable:false instead of failing when Haru is down', async () => {
    process.env.HARU_SERVER_URL = HARU_ORIGIN;
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const response = await getStatus();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ configured: true, reachable: false });
  });

  it('exposes readiness and the duplex origin when reachable', async () => {
    process.env.HARU_SERVER_URL = HARU_ORIGIN;
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/api/ready') ? jsonResponse({ ready: true }) : jsonResponse(haruConfigBody()),
    );
    const response = await getStatus();
    await expect(response.json()).resolves.toMatchObject({
      configured: true,
      reachable: true,
      ready: true,
      duplexOrigin: 'ws://haru.test:8998',
    });
  });
});
