/**
 * GET /api/pbl/v2/haru/status
 *
 * Whether the Haru voice mode is deployed and the server is reachable — the
 * client's gate for showing the voice-practice entry at all. Never fails:
 * an unreachable or misconfigured server answers 200 with the reason, so
 * the UI can degrade quietly instead of surfacing an error toast for a mode
 * the course may simply not use.
 *
 * Also carries the pieces the client shapes its voice UI from: the duplex
 * WebSocket's origin (browsers connect `/api/chat` directly — a WebSocket
 * is not subject to CORS, and proxying binary audio through a route handler
 * would cost a hop per 133 ms frame) and the server's built-in voice list.
 */
import { apiSuccess } from '@/lib/server/api-response';
import {
  fetchHaruConfig,
  resolveHaruServerUrl,
} from '@/lib/pbl/v2/haru/server';

export async function GET() {
  let serverUrl: string | undefined;
  try {
    serverUrl = resolveHaruServerUrl();
  } catch (err) {
    return apiSuccess({
      configured: true,
      reachable: false,
      configError: err instanceof Error ? err.message : String(err),
    });
  }
  if (!serverUrl) {
    return apiSuccess({ configured: false });
  }
  try {
    const config = await fetchHaruConfig(serverUrl);
    return apiSuccess({
      configured: true,
      reachable: true,
      ready: config.ready,
      webrtc: config.webrtc,
      defaultLanguage: config.defaultLanguage,
      languages: config.languages,
      defaultReferences: config.defaultReferences,
      /** ws(s) origin for `/api/chat?session_id=…` — the browser duplexes directly. */
      duplexOrigin: config.serverUrl.replace(/^http/, 'ws'),
    });
  } catch {
    return apiSuccess({ configured: true, reachable: false });
  }
}