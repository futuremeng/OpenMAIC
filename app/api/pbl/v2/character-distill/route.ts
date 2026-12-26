/**
 * POST /api/pbl/v2/character-distill
 *
 * Distills pasted source material about a real person (host, journalist,
 * analyst, …) into the role-play character card the runtime voices, plus
 * few-shot style-exemplar lines and private per-beat objectives. One LLM
 * call, one JSON object, no stream: the client posts
 * `{ sourceMaterial, language?, scenario?, character?, beats? }` and gets
 * the distilled card back in one response.
 *
 * Stage key: `pbl-v2-runtime:character-distill`. It folds into the existing
 * `classroom` capability slot (lib/config/model-slots.ts) — the same slot
 * every other PBL v2 runtime endpoint uses, per that module's rule that
 * purely technical runtime splits get no slot of their own — and as a
 * composite sub-key it inherits the base `pbl-v2-runtime` route through
 * getUserStageRoute's colon-parent backtracking, so an operator pinning
 * `pbl-v2-runtime` covers this endpoint without a new route entry.
 *
 * Error codes: `PARSE_FAILED` 422 when the request was well-formed but the
 * model's output failed deterministic validation (or could not be parsed at
 * all) — 422 rather than 400 because nothing about the request was wrong,
 * and rather than 500 because the failure is the output's, not the server's;
 * `GENERATION_FAILED` 502 when the upstream call itself failed.
 */
import type { NextRequest } from 'next/server';

import { createLogger } from '@/lib/logger';
import { apiError, apiSuccess, modelAuthorizationResponse } from '@/lib/server/api-response';
import { resolveModelFromRequest } from '@/lib/server/resolve-model';
import { withRequestServiceCaller } from '@/lib/server/service-calls/request';
import { createGenerationAiCall } from '@/lib/server/generation/ai-call';

import {
  CharacterDistillError,
  distillCharacter,
  type CharacterDistillInput,
} from '@/lib/pbl/v2/distill-character';

const log = createLogger('PBL v2 Character Distill API');

/** Source-material cap, enforced before any model resolution. */
const MAX_SOURCE_MATERIAL_CHARS = 20000;

export function POST(req: NextRequest) {
  return withRequestServiceCaller(req, () => handle(req));
}

async function handle(req: NextRequest): Promise<Response> {
  let body: CharacterDistillInput;
  try {
    body = (await req.json()) as CharacterDistillInput;
  } catch {
    return apiError('INVALID_REQUEST', 400, 'Request body must be valid JSON.');
  }

  if (typeof body?.sourceMaterial !== 'string' || body.sourceMaterial.trim().length === 0) {
    return apiError('MISSING_REQUIRED_FIELD', 400, '`sourceMaterial` is required.');
  }
  if (body.sourceMaterial.length > MAX_SOURCE_MATERIAL_CHARS) {
    return apiError(
      'INVALID_REQUEST',
      400,
      `\`sourceMaterial\` must be at most ${MAX_SOURCE_MATERIAL_CHARS} characters.`,
    );
  }

  let resolved;
  try {
    resolved = await resolveModelFromRequest(req, 'pbl-v2-runtime:character-distill');
  } catch (err) {
    const authorization = modelAuthorizationResponse(err);
    if (authorization) return authorization;
    log.error('Model resolution failed:', err);
    return apiError('INVALID_REQUEST', 400, err instanceof Error ? err.message : String(err));
  }

  const aiCall = createGenerationAiCall(resolved, 'pbl-v2-runtime:character-distill', {
    abortSignal: req.signal,
  });

  try {
    const result = await distillCharacter(body, aiCall);
    return apiSuccess({ ...result });
  } catch (err) {
    if (err instanceof CharacterDistillError) {
      log.warn(`Character distill rejected model output: ${err.gaps.join('; ')}`);
      return apiError(
        'PARSE_FAILED',
        422,
        'The model output could not be distilled into a valid character card.',
        err.gaps.join('; '),
      );
    }
    log.error('Character distill generation failed:', err);
    return apiError('GENERATION_FAILED', 502, err instanceof Error ? err.message : String(err));
  }
}
