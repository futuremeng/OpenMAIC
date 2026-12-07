/**
 * PBL v2 Haru server client — live smoke against a real Haru server.
 *
 * Gated on `HARU_SERVER_URL` (same env var the app reads), so CI and offline
 * runs skip it: `HARU_SERVER_URL=http://192.168.1.100:8998 npx vitest run
 * tests/pbl/v2/haru-server-live.test.ts`. Proves the seam end to end where
 * the unit tests only prove shape: config parses from the real server, the
 * scenario character compiles into a real session, and the duplex chatUrl
 * comes back well-formed. The session itself is left for Haru's LRU to
 * discard — starting one costs the server a prompt pre-run, nothing more.
 */
import { describe, expect, it } from 'vitest';

import type { PBLScenarioCharacter } from '@/lib/pbl/v2/types';
import {
  createHaruVoiceSession,
  fetchHaruConfig,
  resolveHaruServerUrl,
} from '@/lib/pbl/v2/haru/server';

const live = Boolean(process.env.HARU_SERVER_URL);

const character: PBLScenarioCharacter = {
  id: 'char-live',
  name: '小敏',
  persona: '小敏是一个轻声细语的同学，习惯把自己的情绪说小。',
  situation: '期末前下午的校园咖啡馆，她刚考完一场，很累。',
  boundaries: '不在人多的地方大声说话。',
  openingLine: '嗨……你怎么来了？',
};

describe.runIf(live)('PBL v2 Haru server client (live)', () => {
  it('reads config from the running server', async () => {
    const serverUrl = resolveHaruServerUrl(process.env.HARU_SERVER_URL)!;
    const config = await fetchHaruConfig(serverUrl);
    expect(config.languages.some((lang) => lang.code === 'zh')).toBe(true);
    expect(config.systemPromptMaxChars).toBe(4000);
  });

  it('starts a real voice session for the scenario character', async () => {
    const serverUrl = resolveHaruServerUrl(process.env.HARU_SERVER_URL)!;
    const result = await createHaruVoiceSession(serverUrl, {
      character,
      learnerRole: '她关系很近的朋友',
      learnerName: '同学',
      language: 'zh-CN',
    });
    expect(result.id).toMatch(/^[0-9a-f]{32}$/);
    expect(result.chatUrl).toBe(
      `${process.env.HARU_SERVER_URL!.replace(/^http/, 'ws')}/api/chat?session_id=${result.id}`,
    );
    expect(result.systemPromptChars).toBeLessThanOrEqual(4000);
    expect(result.templateSource).toBe('server');
    expect(result.referenceSource).toBe('server-default');
  });

  it('starts a real voice session for the instructor (teacher card)', async () => {
    const serverUrl = resolveHaruServerUrl(process.env.HARU_SERVER_URL)!;
    const result = await createHaruVoiceSession(serverUrl, {
      instructor: {
        id: 'role-live',
        name: '许洁',
        description:
          '出版学课程教师：武汉大学出版研究院副院长、智慧出版与数字文化系主任、教授、博导，《出版学基础教程》副主编。',
      },
      learnerName: '苏晚清',
      situation: '论证会前的准备阶段，带练把理论读进心里。',
      teachingPoints: ['能解释「把社会效益放在首位、双效统一」(C01-M12-07)'],
      language: 'zh-CN',
    });
    expect(result.id).toMatch(/^[0-9a-f]{32}$/);
    expect(result.systemPromptChars).toBeLessThanOrEqual(4000);
    expect(result.templateSource).toBe('server');
    expect(result.referenceSource).toBe('server-default');
    expect(result.chatUrl).toContain('session_id=');
  });
});
