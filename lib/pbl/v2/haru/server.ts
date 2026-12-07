/**
 * PBL v2 — Haru server client (server-side REST seam).
 *
 * The seam between OpenMAIC's stage side and Haru's voice server, over the
 * REST subset Haru's `server.py` exposes: `GET /api/ready`,
 * `GET /api/config`, `POST /api/reference_audio`, `POST /api/session`. The
 * duplex conversation itself (`/api/chat`) is a browser-side WebSocket, so
 * this module never touches audio streams — it configures, uploads a voice
 * reference, and creates the session, then hands the id back.
 *
 * Server address: `HARU_SERVER_URL` (env, see .env.example) — one
 * operator-configured LAN box per deployment, not per-course data, so it is
 * environment config rather than station config or a user-supplied URL.
 * Unset means the Haru voice mode is simply not deployed: every entry point
 * here reports "not configured" instead of failing obscurely.
 *
 * Template source: `createHaruVoiceSession` renders with the LIVE templates
 * from `/api/config` when reachable, falling back to the repo's built-in
 * synced copy (`./card-templates`) when a template language is missing on the
 * server — the same precedence `haru-card.ts` documents. A live template
 * wins because the server's card wording is what its model was measured
 * against; a newer server may carry card fields the repo copy does not.
 *
 * Reference audio: when the caller supplies no `reference_audio_id`, the
 * scene language's built-in reference is used (`default_references` from
 * `/api/config`, `default` for the server's default language) — Haru's
 * `POST /api/session` requires a reference, and a voice-less session start
 * is always worse than Haru's measured built-in voice.
 */

import { trimmedPBLText } from '../readers';
import type { PBLScenarioCharacter } from '../types';

import {
  HaruPromptTooLongError,
  buildHaruSessionPayload,
  compileHaruCard,
  compileHaruTeacherCard,
  resolveHaruCardTemplate,
  type HaruCardTemplate,
  type HaruInstructorRole,
  type HaruSessionPayload,
} from './haru-card';

// ---------------------------------------------------------------------------
// Server address resolution
// ---------------------------------------------------------------------------

/** The Haru server base URL from the environment, or `undefined` when the
 *  voice mode is not deployed. Throws on a malformed value: a typo'd
 *  `HARU_SERVER_URL` should fail loudly at first use, not read as "unset". */
export function resolveHaruServerUrl(
  envValue: string | undefined = process.env.HARU_SERVER_URL,
): string | undefined {
  const raw = trimmedPBLText(envValue);
  if (raw === '') return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`HARU_SERVER_URL is not a valid URL: ${JSON.stringify(raw)}`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error(`HARU_SERVER_URL must be http(s): ${JSON.stringify(raw)}`);
  }
  if (url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    throw new Error(
      `HARU_SERVER_URL must be a bare origin (no query, fragment or credentials): ${JSON.stringify(raw)}`,
    );
  }
  // A path prefix is allowed (a reverse proxy may mount Haru under one);
  // normalize only by stripping trailing slashes from it.
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${path === '/' ? '' : path}`;
}

// ---------------------------------------------------------------------------
// REST calls
// ---------------------------------------------------------------------------

/** A non-2xx response from the Haru server: `haruCode` is the server's own
 *  stable code (`prompt_too_long`, `reference_not_found`, …) when present. */
export class HaruServerError extends Error {
  constructor(
    message: string,
    public readonly httpStatus: number,
    public readonly haruCode?: string,
  ) {
    super(message);
    this.name = 'HaruServerError';
  }
}

/** Per-call timeout budgets (ms): config/status reads are small; session
 *  creation and voice upload run server-side decoding, so they get the
 *  30 s the Haru live tests already use for those endpoints. */
const STATUS_TIMEOUT_MS = 5_000;
const SESSION_TIMEOUT_MS = 30_000;

/** One language entry from Haru's `/api/config` `languages` list. */
export interface HaruServerLanguage {
  code: string;
  label: string;
}

/** One built-in voice reference from `/api/config` `default_references`. */
export interface HaruDefaultReference {
  id: string;
  seconds?: number;
  preview_url?: string;
}

/** The subset of Haru's `GET /api/config` this module consumes. Unknown
 *  members (card presets, playout, time limits, …) are deliberately ignored:
 *  a server may carry more than the contract here needs. */
export interface HaruServerConfig {
  serverUrl: string;
  ready: boolean;
  webrtc: boolean;
  defaultLanguage: string;
  systemPromptMaxChars?: number;
  languages: HaruServerLanguage[];
  defaultReferences: Record<string, HaruDefaultReference>;
  cardTemplates: Partial<Record<string, HaruCardTemplate>>;
}

async function haruFetch(
  serverUrl: string,
  path: string,
  init: RequestInit & { timeoutMs: number },
): Promise<Response> {
  const { timeoutMs, ...requestInit } = init;
  return await fetch(`${serverUrl}${path}`, {
    ...requestInit,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** Read a Haru JSON error body without throwing on a non-JSON body. */
async function haruErrorFrom(response: Response): Promise<HaruServerError> {
  let code: string | undefined;
  let message = `Haru server responded ${response.status}`;
  try {
    const body = (await response.json()) as { code?: unknown; error?: unknown };
    if (typeof body.code === 'string') code = body.code;
    if (typeof body.error === 'string' && body.error !== '') message = body.error;
  } catch {
    // not JSON — the status message stands
  }
  return new HaruServerError(message, response.status, code);
}

function asObjectArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => isRecord(item))
    : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asTemplate(value: unknown): HaruCardTemplate | undefined {
  if (!isRecord(value) || typeof value.lead !== 'string' || !isRecord(value.headers))
    return undefined;
  const headers: Record<string, string> = {};
  for (const [key, header] of Object.entries(value.headers)) {
    if (typeof header === 'string') headers[key] = header;
  }
  const asEnum = (raw: unknown): Record<string, string> | undefined => {
    if (!isRecord(raw)) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') out[k] = v;
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const template: HaruCardTemplate = {
    lead: value.lead,
    headers: headers as HaruCardTemplate['headers'],
  };
  const gender = asEnum(value.gender);
  const backchannel = asEnum(value.backchannel);
  if (gender) template.gender = gender;
  if (backchannel) template.backchannel = backchannel;
  return template;
}

/** Fetch and validate Haru's config. Throws `HaruServerError` on a non-2xx
 *  and a plain `Error` when unreachable or the body is not the expected
 *  shape — callers distinguish via `catch`. */
export async function fetchHaruConfig(serverUrl: string): Promise<HaruServerConfig> {
  const [readyRes, configRes] = await Promise.all([
    haruFetch(serverUrl, '/api/ready', { timeoutMs: STATUS_TIMEOUT_MS }).catch(() => undefined),
    haruFetch(serverUrl, '/api/config', { timeoutMs: STATUS_TIMEOUT_MS }),
  ]);
  if (!configRes.ok) throw await haruErrorFrom(configRes);
  let body: Record<string, unknown>;
  try {
    body = (await configRes.json()) as Record<string, unknown>;
  } catch {
    throw new Error('Haru /api/config did not return JSON');
  }
  const cardTemplates: Partial<Record<string, HaruCardTemplate>> = {};
  if (isRecord(body.card_templates)) {
    for (const [code, template] of Object.entries(body.card_templates)) {
      const parsed = asTemplate(template);
      if (parsed) cardTemplates[code] = parsed;
    }
  }
  const defaultReferences: Record<string, HaruDefaultReference> = {};
  if (isRecord(body.default_references)) {
    for (const [code, ref] of Object.entries(body.default_references)) {
      if (isRecord(ref) && typeof ref.id === 'string') {
        defaultReferences[code] = { id: ref.id };
      }
    }
  }
  const languages = asObjectArray(body.languages)
    .filter((entry): entry is { code: string; label: string } => typeof entry.code === 'string')
    .map((entry) => ({
      code: entry.code,
      label: typeof entry.label === 'string' ? entry.label : entry.code,
    }));
  return {
    serverUrl,
    ready: readyRes?.ok === true,
    webrtc: body.webrtc === true,
    defaultLanguage: typeof body.default_language === 'string' ? body.default_language : '',
    systemPromptMaxChars:
      typeof body.system_prompt_max_chars === 'number' ? body.system_prompt_max_chars : undefined,
    languages,
    defaultReferences,
    cardTemplates,
  };
}

/** Result of `POST /api/reference_audio`: a stored reference id and the
 *  server's measured clip length. */
export interface HaruReferenceUploadResult {
  id: string;
  seconds: number;
  trimmed: boolean;
}

/** Upload a voice clip (any audio the server can decode; the app sends WAV). */
export async function uploadHaruReferenceAudio(
  serverUrl: string,
  body: Uint8Array,
  contentType = 'audio/wav',
): Promise<HaruReferenceUploadResult> {
  const response = await haruFetch(serverUrl, '/api/reference_audio', {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body: body as BodyInit,
    timeoutMs: SESSION_TIMEOUT_MS,
  });
  if (!response.ok) throw await haruErrorFrom(response);
  const result = (await response.json()) as { id?: unknown; seconds?: unknown; trimmed?: unknown };
  if (typeof result.id !== 'string') throw new Error('Haru reference upload returned no id');
  return {
    id: result.id,
    seconds: typeof result.seconds === 'number' ? result.seconds : 0,
    trimmed: result.trimmed === true,
  };
}

/** Create a Haru session and return its id. Mirrors `haru-card.ts`'s
 *  `HaruSessionPayload`: `{ system_prompt, reference_audio_id?, guidance_scale }`. */
export async function createHaruSession(
  serverUrl: string,
  payload: HaruSessionPayload,
): Promise<string> {
  const response = await haruFetch(serverUrl, '/api/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    timeoutMs: SESSION_TIMEOUT_MS,
  });
  if (!response.ok) throw await haruErrorFrom(response);
  const result = (await response.json()) as { id?: unknown };
  if (typeof result.id !== 'string') throw new Error('Haru session creation returned no id');
  return result.id;
}

// ---------------------------------------------------------------------------
// Language resolution against a live server
// ---------------------------------------------------------------------------

/** The BCP-47 subtag (`zh-CN` → `zh`) a live-server lookup keys by. */
export function haruLanguageSubtag(language: string | undefined): string {
  return trimmedPBLText(language).toLowerCase().split(/[-_]/)[0] ?? '';
}

/** Pick the built-in reference id for a scene language against a live
 *  server's `default_references`: the language's own when it has a built-in
 *  voice, otherwise the server's default language's, otherwise `default`
 *  (Haru's id for its own default — a missing map still resolves there). */
export function pickHaruDefaultReferenceId(
  config: Pick<HaruServerConfig, 'defaultLanguage' | 'defaultReferences'>,
  language: string | undefined,
): string {
  const subtag = haruLanguageSubtag(language);
  if (subtag && config.defaultReferences[subtag]) return config.defaultReferences[subtag]!.id;
  const defaultSubtag = haruLanguageSubtag(config.defaultLanguage);
  if (defaultSubtag && config.defaultReferences[defaultSubtag]) {
    return config.defaultReferences[defaultSubtag]!.id;
  }
  return 'default';
}

/** Pick a card template from a live server's templates for a language, or
 *  `undefined` when the server has none for it (the caller then falls back
 *  to the repo's built-in template). */
export function pickHaruLiveTemplate(
  config: Pick<HaruServerConfig, 'cardTemplates'>,
  language: string | undefined,
): HaruCardTemplate | undefined {
  const subtag = haruLanguageSubtag(language);
  return subtag ? config.cardTemplates[subtag] : undefined;
}

// ---------------------------------------------------------------------------
// createHaruVoiceSession — the one orchestration entry point
// ---------------------------------------------------------------------------

/** What the app hands over to start a voice session: the scenario character
 *  to voice plus the same scene facts `haru-card.ts`'s `HaruCompileInput`
 *  takes, and the optional per-session voice overrides.
 *
 *  One input voices exactly ONE side: `character` weaves the counterpart
 *  card (`compileHaruCard`), `instructor` weaves the teacher card
 *  (`compileHaruTeacherCard`, teaching rules instead of performance motive).
 *  When both are present `instructor` wins — the teacher is the side worth
 *  starting a session for first, and a caller asking for both wants the
 *  teacher. */
export interface HaruVoiceSessionInput {
  character?: PBLScenarioCharacter;
  /** The instructor role to voice instead of the scenario character. */
  instructor?: HaruInstructorRole;
  learnerRole?: string;
  learnerName?: string;
  /** The current role-play beat's private objective, when authored. */
  beatObjective?: string;
  /** Teacher card only: where the course stands right now. */
  situation?: string;
  /** Teacher card only: the gains / graph codes to teach toward. */
  teachingPoints?: string[];
  /** BCP-47 code of the scene language. */
  language?: string;
  /** An already-uploaded reference id; when blank the server's built-in
   *  voice for the scene language starts the session (see module header). */
  referenceAudioId?: string;
  guidanceScale?: number;
  /** 声线稳定:钉住采样种子的确定性演绎;省略 = 自然方差。 */
  seed?: number;
}

export interface HaruVoiceSessionResult {
  /** The Haru session id — what the browser connects `/api/chat` with. */
  id: string;
  systemPromptChars: number;
  templateSource: 'server' | 'built-in';
  referenceSource: 'uploaded' | 'server-default';
  /** The ws(s) URL the browser duplexes on (`/api/chat?session_id=…`). */
  chatUrl: string;
}

/** Compile the scenario character and start a Haru voice session end to end:
 *  live config → template + default-reference resolution → `compileHaruCard`
 *  → `buildHaruSessionPayload` → `POST /api/session`.
 *
 *  Failure shapes the caller (the session API route) maps:
 *  `HaruPromptTooLongError` is the persona's fault (422, shorten it at the
 *  source), `HaruServerError` is the server's (pass its code through), a
 *  fetch failure is the link's (502). */
export async function createHaruVoiceSession(
  serverUrl: string,
  input: HaruVoiceSessionInput,
): Promise<HaruVoiceSessionResult> {
  const config = await fetchHaruConfig(serverUrl);

  const liveTemplate = pickHaruLiveTemplate(config, input.language);
  const template = liveTemplate ?? resolveHaruCardTemplate(input.language);
  if (!template) {
    throw new Error(
      `No Haru card template for language ${JSON.stringify(trimmedPBLText(input.language))} on either ` +
        `the Haru server or the built-in set.`,
    );
  }

  const uploadedReference = trimmedPBLText(input.referenceAudioId);
  const referenceAudioId = uploadedReference || pickHaruDefaultReferenceId(config, input.language);

  const card = input.instructor
    ? compileHaruTeacherCard({
        instructor: input.instructor,
        learnerName: input.learnerName,
        situation: input.situation,
        teachingPoints: input.teachingPoints,
        language: input.language,
      })
    : compileHaruCard({
        character: input.character!,
        learnerRole: input.learnerRole,
        learnerName: input.learnerName,
        beatObjective: input.beatObjective,
        language: input.language,
      });
  const payload: HaruSessionPayload = buildHaruSessionPayload({
    card,
    template,
    referenceAudioId,
    language: input.language,
    guidanceScale: input.guidanceScale,
    seed: input.seed,
  });

  const id = await createHaruSession(serverUrl, payload);
  const base = serverUrl.replace(/^http/, 'ws');
  return {
    id,
    systemPromptChars: payload.system_prompt.length,
    templateSource: liveTemplate ? 'server' : 'built-in',
    referenceSource: uploadedReference ? 'uploaded' : 'server-default',
    chatUrl: `${base}/api/chat?session_id=${encodeURIComponent(id)}`,
  };
}

export { HaruPromptTooLongError };
