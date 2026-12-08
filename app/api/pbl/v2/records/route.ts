import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import { apiError } from '@/lib/server/api-response';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { buildRecordFiles, type RecordAudioEntry } from '@/lib/pbl/v2/records';
import { applyLearnerState, type PBLLearnerState } from '@/lib/pbl/v2/runtime/learner-state';
import { hasPBLProjectV2Containers, type PBLProjectV2 } from '@/lib/pbl/v2/types';
import { pblSnapshotRecordPayload } from '@/lib/pbl/v2/runtime/record-payloads';

/**
 * PBL v2 — 学习记录导出/导入(OpenMAICData 的 records/ 目录)。
 *
 * 记录 = 自足目录:文本记录(md) + learner-state.json + 音频(ogg)。
 * 文本从 pg 取(document_scenes 设计骨架 + 最新 pbl_snapshot 的
 * learnerState),音频从浏览器音频架来(IndexedDB 才是它的真值,
 * 服务器没有字节)——所以导出请求带音频,导入响应带音频。
 *
 * 目录不进 git(OpenMAICData .gitignore 收 `records/`),定位是
 * 备份/换机器/示范答辩回放。
 */

/** 课程数据仓根。默认取仓库旁邻目录,`OPENMAIC_DATA_DIR` 可覆盖。 */
export function resolveDataDir(): string {
  return process.env.OPENMAIC_DATA_DIR?.trim() || path.resolve(process.cwd(), '../OpenMAICData');
}

function recordRoot(courseSlug: string): string {
  return path.join(resolveDataDir(), courseSlug, 'records');
}

interface ExportAudioWire {
  id: string;
  durationMs: number;
  /** base64 的 Ogg 字节。 */
  data: string;
}

function decodeAudio(entries: unknown): RecordAudioEntry[] {
  if (!Array.isArray(entries)) return [];
  const decoded: RecordAudioEntry[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const wire = entry as ExportAudioWire;
    if (typeof wire.id !== 'string' || typeof wire.data !== 'string') continue;
    const audio = Uint8Array.from(atob(wire.data), (char) => char.charCodeAt(0));
    decoded.push({ id: wire.id, audio, durationMs: Number(wire.durationMs) || 0 });
  }
  return decoded;
}

function encodeAudio(entries: RecordAudioEntry[]): ExportAudioWire[] {
  return entries.map((entry) => {
    let binary = '';
    for (const byte of entry.audio) binary += String.fromCharCode(byte);
    return { id: entry.id, durationMs: entry.durationMs, data: btoa(binary) };
  });
}

/** 最新一份 pbl_snapshot 的 learnerState;没有快照返回 undefined。 */
async function latestLearnerState(
  query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>,
  courseSlug: string,
): Promise<PBLLearnerState | undefined> {
  const result = await query(
    `SELECT rr.data->'payload'->'learnerState' AS "learnerState"
       FROM runtime_records rr
       JOIN runtime_sessions rs ON rs.id = rr.session_id
      WHERE rs.stage_id = $1 AND rs.kind = 'pbl'
        AND rr.data->'payload'->>'kind' = 'pbl_snapshot'
      ORDER BY rr.seq DESC LIMIT 1`,
    [courseSlug],
  );
  const row = result.rows[0] as { learnerState?: PBLLearnerState } | undefined;
  return row?.learnerState;
}

async function latestProject(
  query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>,
  courseSlug: string,
): Promise<PBLProjectV2 | undefined> {
  const result = await query(
    `SELECT data FROM document_scenes WHERE stage_id = $1 ORDER BY scene_order LIMIT 1`,
    [courseSlug],
  );
  const row = result.rows[0] as { data?: { content?: { projectV2?: unknown } } } | undefined;
  const project = row?.data?.content?.projectV2;
  return hasPBLProjectV2Containers(project) ? (project as PBLProjectV2) : undefined;
}

export async function GET(request: NextRequest) {
  const courseSlug = request.nextUrl.searchParams.get('course')?.trim();
  if (!courseSlug) return apiError('MISSING_REQUIRED_FIELD', 400, 'course is required');
  try {
    const root = recordRoot(courseSlug);
    let entries: string[] = [];
    try {
      entries = await readdir(root);
    } catch {
      entries = [];
    }
    const dirs = entries.sort().reverse();
    const summaries = await Promise.all(
      dirs.map(async (dir) => {
        try {
          const manifest = JSON.parse(
            await readFile(path.join(root, dir, 'manifest.json'), 'utf8'),
          );
          return { dir, exportedAt: manifest.exportedAt, counts: manifest.counts };
        } catch {
          return { dir, exportedAt: null, counts: null };
        }
      }),
    );
    return NextResponse.json({ courseSlug, records: summaries });
  } catch (error) {
    return apiError('INTERNAL_ERROR', 500, String(error instanceof Error ? error.message : error));
  }
}

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as {
    action?: unknown;
    course?: unknown;
    audio?: unknown;
    recordDir?: unknown;
    learnerKey?: unknown;
  } | null;
  const courseSlug = typeof body?.course === 'string' ? body.course.trim() : '';
  const action = typeof body?.action === 'string' ? body.action : '';
  if (!courseSlug) return apiError('MISSING_REQUIRED_FIELD', 400, 'course is required');

  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) return apiError('MISSING_REQUIRED_FIELD', 400, 'DATABASE_URL is unset');
  const provider = await getServerPersistenceProvider(connectionString);
  const query = async (sql: string, params?: unknown[]) => {
    const result = await provider.pool.query(sql, params);
    return { rows: result.rows };
  };

  try {
    if (action === 'export') {
      const audio = decodeAudio(body?.audio);
      const project = await latestProject(query, courseSlug);
      if (!project) {
        return apiError('ASSET_NOT_FOUND', 404, `no document scenes for ${courseSlug}`);
      }
      const learnerState = await latestLearnerState(query, courseSlug);
      const merged = learnerState ? applyLearnerState(project, learnerState) : project;
      const exportedAt = new Date().toISOString();
      const files = buildRecordFiles({
        courseSlug,
        exportedAt,
        project: merged,
        learnerState: learnerState ?? {
          uiPhase: merged.uiPhase ?? 'hero',
          status: merged.status ?? 'active',
          milestones: [],
          submissions: [],
          evaluations: [],
          threads: merged.threads ?? [],
          engagementEvents: [],
        },
        audio,
      });
      const recordDir = exportedAt.replace(/:/g, '-').replace(/\..+$/, '');
      for (const file of files) {
        const target = path.join(recordRoot(courseSlug), recordDir, file.path);
        await mkdir(path.dirname(target), { recursive: true });
        if (file.bytes) await writeFile(target, file.bytes);
        else await writeFile(target, file.text ?? '', 'utf8');
      }
      return NextResponse.json({ courseSlug, recordDir, files: files.map((f) => f.path) });
    }

    if (action === 'import') {
      const recordDir = typeof body?.recordDir === 'string' ? body.recordDir.trim() : '';
      if (!recordDir) return apiError('MISSING_REQUIRED_FIELD', 400, 'recordDir is required');
      const dir = path.join(recordRoot(courseSlug), recordDir);
      const raw = await readFile(path.join(dir, 'learner-state.json'), 'utf8');
      const learnerState = JSON.parse(raw) as PBLLearnerState;
      if (!Array.isArray(learnerState.threads)) {
        return apiError('INVALID_REQUEST', 400, 'learner-state.json has no threads');
      }

      // 导入落到哪条会话:请求带 learnerKey(页面知道自己是哪条)最准;
      // 没带就退到该 stage 最近更新的一条;都没有按 id 约定开一条。
      const learnerKey = typeof body?.learnerKey === 'string' ? body.learnerKey.trim() : '';
      const existing = (
        await query(
          learnerKey
            ? `SELECT id FROM runtime_sessions
                WHERE stage_id = $1 AND kind = 'pbl' AND learner_key = $2 LIMIT 1`
            : `SELECT id FROM runtime_sessions
                WHERE stage_id = $1 AND kind = 'pbl'
                ORDER BY updated_at DESC LIMIT 1`,
          learnerKey ? [courseSlug, learnerKey] : [courseSlug],
        )
      ).rows as Array<{ id: string }>;
      const sessionId =
        existing[0]?.id ?? `pbl-${courseSlug}-${learnerKey || `anon:${crypto.randomUUID()}`}`;

      const snapshot = await provider.runtimeStore.appendRecord({
        id: crypto.randomUUID(),
        sessionId,
        createdAt: new Date().toISOString(),
        payload: pblSnapshotRecordPayload({
          epoch: learnerState.runtimeResetEpoch ?? 0,
          learnerState,
          anchor: {},
          reason: 'backfill',
        }),
      });

      // 音频跟着记录走:读盘回传给浏览器,写回 IndexedDB 货架。
      let audio: RecordAudioEntry[] = [];
      try {
        const audioDir = path.join(dir, 'audio');
        const audioFiles = await readdir(audioDir);
        audio = await Promise.all(
          audioFiles
            .filter((name) => name.endsWith('.ogg'))
            .map(async (name) => {
              const buffer = await readFile(path.join(audioDir, name));
              return {
                id: name.replace(/\.ogg$/, ''),
                audio: new Uint8Array(buffer),
                durationMs: 0,
              };
            }),
        );
      } catch {
        audio = [];
      }

      return NextResponse.json({
        courseSlug,
        recordDir,
        recordId: snapshot.id,
        audio: encodeAudio(audio),
        counts: {
          threads: learnerState.threads.length,
          submissions: learnerState.submissions.length,
          evaluations: learnerState.evaluations.length,
        },
      });
    }

    return apiError('INVALID_REQUEST', 400, `unknown action: ${action}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no document scenes|ENOENT/.test(message)) {
      return apiError('ASSET_NOT_FOUND', 404, message);
    }
    return apiError('INTERNAL_ERROR', 500, message);
  }
}
