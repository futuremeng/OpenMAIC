/**
 * POST /api/pbl/v2/haru/reference_audio
 *
 * Upload a voice clip as the raw request body (the app sends WAV) to Haru's
 * `POST /api/reference_audio` and hand back the stored reference id for
 * `POST /api/pbl/v2/haru/session`. The body size is capped before forwarding:
 * Haru decodes and trims server-side anyway, but a 200 MB accident should die
 * here, not in the voice server's memory.
 */
import type { NextRequest } from 'next/server';

import { createLogger } from '@/lib/logger';
import { apiError, apiSuccess } from '@/lib/server/api-response';
import {
  HaruServerError,
  resolveHaruServerUrl,
  uploadHaruReferenceAudio,
} from '@/lib/pbl/v2/haru/server';

const log = createLogger('PBL v2 Haru Reference Audio API');

/** 20 MB of audio is minutes of speech — Haru keeps only its last few
 *  seconds — so anything larger is a mistake, not a voice clip. */
const MAX_BODY_BYTES = 20 * 1024 * 1024;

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

  const body = new Uint8Array(await req.arrayBuffer());
  if (body.byteLength === 0) {
    return apiError('MISSING_REQUIRED_FIELD', 400, 'The reference-audio upload body is empty.');
  }
  if (body.byteLength > MAX_BODY_BYTES) {
    return apiError(
      'INVALID_REQUEST',
      413,
      `The reference-audio upload exceeds ${MAX_BODY_BYTES} bytes.`,
    );
  }

  const contentType = req.headers.get('content-type') || 'audio/wav';
  try {
    const result = await uploadHaruReferenceAudio(serverUrl, body, contentType);
    return apiSuccess({ ...result });
  } catch (err) {
    if (err instanceof HaruServerError) {
      return apiError('INVALID_REQUEST', err.httpStatus, err.message, err.haruCode);
    }
    log.error('Haru reference-audio upload failed:', err);
    return apiError('UPSTREAM_ERROR', 502, err instanceof Error ? err.message : String(err));
  }
}
