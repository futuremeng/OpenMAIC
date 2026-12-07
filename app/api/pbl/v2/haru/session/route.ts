/**
 * POST /api/pbl/v2/haru/session
 *
 * Start a Haru voice session for a scenario's role-play character: the
 * client posts the compile input (character + scene facts + optional
 * reference id), the server compiles the card with `createHaruVoiceSession`
 * (live template → built-in fallback, uploaded voice → server-default voice)
 * and returns Haru's session id plus the duplex `chatUrl` the browser
 * connects next.
 *
 * Compiling server-side rather than in the browser keeps two things in one
 * place: the live templates and the 4000-char cap belong to the Haru server,
 * and the one error the UI must act on — `HARU_PROMPT_TOO_LONG` (422) —
 * arrives with the concrete length so the settings dialog can point the
 * author at the persona to shorten (the persona dominates card length; see
 * `haru-card.ts`'s length policy for why it is never silently truncated).
 *
 * No model stage: Haru is a voice server, not an LLM slot, so unlike the
 * sibling PBL v2 routes this one resolves no model and needs no stage key.
 */
import type { NextRequest } from 'next/server';

import { createLogger } from '@/lib/logger';
import { apiError, apiSuccess } from '@/lib/server/api-response';
import {
  HaruServerError,
  createHaruVoiceSession,
  resolveHaruServerUrl,
} from '@/lib/pbl/v2/haru/server';
import { HaruPromptTooLongError } from '@/lib/pbl/v2/haru/haru-card';
import type { HaruVoiceSessionInput } from '@/lib/pbl/v2/haru/server';

const log = createLogger('PBL v2 Haru Session API');

export async function POST(req: NextRequest) {
  let serverUrl: string;
  try {
    serverUrl = resolveHaruServerUrl() ?? '';
  } catch (err) {
    return apiError('INVALID_URL', 500, err instanceof Error ? err.message : String(err));
  }
  if (serverUrl === '') {
    return apiError(
      'HARU_NOT_CONFIGURED',
      503,
      '`HARU_SERVER_URL` is not set; the Haru voice mode is not deployed.',
    );
  }

  let body: HaruVoiceSessionInput;
  try {
    body = (await req.json()) as HaruVoiceSessionInput;
  } catch {
    return apiError('INVALID_REQUEST', 400, 'Request body must be valid JSON.');
  }
  const character = body?.character;
  const hasCharacter =
    typeof character === 'object' &&
    character !== null &&
    typeof (character as { id?: unknown }).id === 'string' &&
    typeof (character as { persona?: unknown }).persona === 'string';
  const instructor = body?.instructor;
  const hasInstructor =
    typeof instructor === 'object' &&
    instructor !== null &&
    typeof (instructor as { name?: unknown }).name === 'string';
  if (!hasCharacter && !hasInstructor) {
    return apiError(
      'MISSING_REQUIRED_FIELD',
      400,
      '`character` with `id` and `persona`, or an `instructor` with `name`, is required.',
    );
  }

  try {
    const result = await createHaruVoiceSession(serverUrl, body);
    log.info(
      `Haru voice session ${result.id.slice(0, 8)} started ` +
        `(${result.systemPromptChars}-char prompt, ${result.templateSource} template, ${result.referenceSource} reference)`,
    );
    return apiSuccess({ ...result });
  } catch (err) {
    if (err instanceof HaruPromptTooLongError) {
      return apiError('HARU_PROMPT_TOO_LONG', 422, err.message, `${err.length}/${err.maxChars}`);
    }
    if (err instanceof HaruServerError) {
      return apiError(
        'UPSTREAM_ERROR',
        err.httpStatus >= 500 ? 502 : err.httpStatus,
        err.message,
        err.haruCode,
      );
    }
    log.error('Haru voice session start failed:', err);
    return apiError('UPSTREAM_ERROR', 502, err instanceof Error ? err.message : String(err));
  }
}
