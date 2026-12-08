'use client';

/**
 * PBL v2 — 学习记录导出/导入按钮(OpenMAICData 的 records/ 目录)。
 *
 * 导出:把页面音频架的字节随请求带上去(音频的真值在浏览器
 * IndexedDB,服务器没有),文本记录由服务器从 pg 组装。
 * 导入:记录目录读回来,学习状态落 pg 会话;音频响应回来写回
 * 货架,然后整页刷新——线程按导入的状态重建。
 *
 * 记录不进 git;定位是备份、换机器、示范答辩回放。
 */

import { useState } from 'react';
import { useParams } from 'next/navigation';
import { Download, Upload } from 'lucide-react';

import { useI18n } from '@/lib/hooks/use-i18n';
import { listUtteranceAudio, rememberUtteranceAudios } from '@/lib/pbl/v2/haru/voice-utterances';
import { getLearnerKey } from '@/lib/runtime/learner-key';

interface ExportWireAudio {
  id: string;
  durationMs: number;
  data: string;
}

function encodeAudioBytes(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

function decodeAudioWire(wire: ExportWireAudio): {
  id: string;
  audio: Uint8Array;
  durationMs: number;
} {
  const binary = atob(wire.data);
  const audio = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) audio[i] = binary.charCodeAt(i);
  return { id: wire.id, audio, durationMs: wire.durationMs };
}

export function RecordsButtons() {
  const { t } = useI18n();
  const params = useParams<{ id: string }>();
  const courseSlug = params?.id ?? '';
  const [busy, setBusy] = useState<'export' | 'import' | null>(null);

  async function handleExport() {
    if (!courseSlug || busy) return;
    setBusy('export');
    try {
      const audio = listUtteranceAudio().map((entry) => ({
        id: entry.id,
        durationMs: entry.durationMs,
        data: encodeAudioBytes(entry.audio),
      }));
      const res = await fetch('/api/pbl/v2/records', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'export', course: courseSlug, audio }),
      });
      if (!res.ok) {
        const detail = await res.text();
        window.alert(`${t('pbl.v2.chat.exportFailed')}: ${detail}`);
        return;
      }
      const result = (await res.json()) as { recordDir: string };
      window.alert(`${t('pbl.v2.chat.exportDone')} records/${result.recordDir}/`);
    } catch (error) {
      window.alert(`${t('pbl.v2.chat.exportFailed')}: ${String(error)}`);
    } finally {
      setBusy(null);
    }
  }

  async function handleImport() {
    if (!courseSlug || busy) return;
    setBusy('import');
    try {
      const listRes = await fetch(`/api/pbl/v2/records?course=${encodeURIComponent(courseSlug)}`);
      if (!listRes.ok) {
        window.alert(t('pbl.v2.chat.exportFailed'));
        return;
      }
      const list = (await listRes.json()) as { records: Array<{ dir: string }> };
      if (list.records.length === 0) {
        window.alert(t('pbl.v2.chat.recordsNone'));
        return;
      }
      const latest = list.records[0]!.dir;
      const picked = window.prompt(t('pbl.v2.chat.importPick'), latest);
      if (!picked || !picked.trim()) return;
      const res = await fetch('/api/pbl/v2/records', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'import',
          course: courseSlug,
          recordDir: picked.trim(),
          learnerKey: await getLearnerKey(),
        }),
      });
      if (!res.ok) {
        window.alert(`${t('pbl.v2.chat.importFailed')}: ${await res.text()}`);
        return;
      }
      const result = (await res.json()) as { audio: ExportWireAudio[] };
      rememberUtteranceAudios(result.audio.map(decodeAudioWire));
      // 线程按导入的状态重建——整页刷新最省事也最对。
      window.location.reload();
    } catch (error) {
      window.alert(`${t('pbl.v2.chat.importFailed')}: ${String(error)}`);
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={handleExport}
        disabled={busy !== null}
        className="flex items-center gap-1 rounded-md border border-cyan-100/[0.13] bg-slate-700/25 px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
      >
        <Download className="h-3 w-3" />
        {t('pbl.v2.chat.exportRecords')}
      </button>
      <button
        type="button"
        onClick={handleImport}
        disabled={busy !== null}
        className="flex items-center gap-1 rounded-md border border-cyan-100/[0.13] bg-slate-700/25 px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
      >
        <Upload className="h-3 w-3" />
        {t('pbl.v2.chat.importRecords')}
      </button>
    </>
  );
}
