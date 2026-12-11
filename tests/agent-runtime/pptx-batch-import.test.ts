/**
 * One-off batch runner: every 课件 PPT through the real `import_pptx`
 * pipeline into the 10 seeded course documents (owner-bound PG store).
 *
 * Skipped unless `PPTX_BATCH_IMPORT=1`, so a normal suite run (or a machine
 * without the 20261116 交付包) never touches it. Idempotent: a retry of the
 * same file reports its existing receipt instead of appending a second copy.
 *
 * Usage: PPTX_BATCH_IMPORT=1 npx vitest run tests/agent-runtime/pptx-batch-import.test.ts
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { buildImportPptxTool, PPTX_MIME } from '@/lib/server/agent-runtime/import-pptx';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';

// CI and any machine without the 交付包 lack .env.local; a top-level read
// crashed the file's collection even with the batch gate off.
const ENV_LOCAL = join(process.cwd(), '.env.local');
if (existsSync(ENV_LOCAL)) {
  for (const line of readFileSync(ENV_LOCAL, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
}

const OWNER = 'anon:79085857-3fe6-4255-9f41-f17865fe0baa';
const PPT_DIR = join(
  process.env.HOME ?? '',
  'Desktop/孟繁永的文件/武汉大学/出版学基础教程/20261116/课件ppt',
);

/** course slug → PPT filenames, textbook-chapter order within each course. */
const MAPPING: Record<string, string[]> = {
  daoyan: ['0 导言.pptx'],
  'ch01-zhishitixi': [
    '1.1出版的内涵、属性与功能.pptx',
    '1.2出版学的理论渊源与知识谱系.pptx',
    '1.3建构中国特色出版学自主知识体系.pptx',
  ],
  'ch09-chushi': [
    '2.1前印刷时期.pptx',
    '2.2印刷出版时期.pptx',
    '2.3融合出版时期.pptx',
    '2.4出版发展史的当代启示.pptx',
  ],
  'ch02-wenhuabenzhi': [
    '3.1出版的文化本质与定位.pptx',
    '3.2中华优秀出版传统及其文化积淀.pptx',
    '3.3红色出版文化及其初心使命.pptx',
    '3.4社会主义先进出版文化及其时代价值.pptx',
    '3.5“两个结合”与出版的文明使命.pptx',
  ],
  'ch03-ziyuanpeizhi': [
    '4.1出版资源概述.pptx',
    '4.2出版内容资源.pptx',
    '4.3出版版权资源.pptx',
    '4.4出版人才资源.pptx',
    '4.5出版资源配置.pptx',
  ],
  'ch04-yunxingjizhi': [
    '5.1出版活动的主体.pptx',
    '5.2出版活动的客体.pptx',
    '5.3出版业务流程.pptx',
    '5.4出版活动的运行机制.pptx',
  ],
  'ch05-xichang': [
    '6.1出版市场细分与目标市场.pptx',
    '6.2主题出版.pptx',
    '6.3大众出版.pptx',
    '6.4教育出版.pptx',
    '6.5专业与学术出版.pptx',
  ],
  'ch06-zhili': [
    '7.1出版业高质量发展的制度保障.pptx',
    '7.2出版治理主体与客体.pptx',
    '7.3出版治理制度.pptx',
    '7.4出版治理工具.pptx',
  ],
  'ch07-gonggongfuwu': [
    '8.1读者与阅读.pptx',
    '8.2分众阅读与阅读服务.pptx',
    '8.3出版公共服务与均等供给.pptx',
    '8.4全民阅读与书香社会建设.pptx',
    '8.5数字阅读与服务创新.pptx',
  ],
  'ch08-guojihua': [
    '9.1出版国际化与文明交流互鉴.pptx',
    '9.2出版物进出口.pptx',
    '9.3国际版权贸易.pptx',
    '9.4国际合作出版.pptx',
  ],
};

const enabled = process.env.PPTX_BATCH_IMPORT === '1' && existsSync(PPT_DIR);

describe.runIf(enabled)('pptx batch import (20261116 课件 → document_stages)', () => {
  it(
    'imports every 课件 PPT through import_pptx',
    async () => {
      const store = await getOwnerScopedDocumentStore(OWNER);
      const failures: string[] = [];
      for (const [course, files] of Object.entries(MAPPING)) {
        for (const [i, file] of files.entries()) {
          const materialId = `mat-batch-${course}-${i + 1}`;
          const bytes = readFileSync(join(PPT_DIR, file));
          const tool = buildImportPptxTool({
            store,
            stageAccess: async () => ({ kind: 'owned' as const }),
            onCheckpoint: (info) => console.log(`  [checkpoint] ${info.detail}`),
            sessionId: 'batch-pptx-import',
            resolveMaterial: async (_sid, mid) =>
              mid === materialId
                ? {
                    id: mid,
                    kind: 'source',
                    title: file,
                    hasBytes: true,
                    read: async () => ({ bytes, mime: PPTX_MIME }),
                  }
                : null,
          });
          const res = (await tool.execute(
            `call-${course}-${i + 1}`,
            { stageId: course, materialId },
            undefined,
          )) as { content: { text: string }[]; isError?: boolean };
          const text = res.content?.[0]?.text ?? '(no text)';
          if (res.isError) failures.push(`${course} <- ${file}: ${text.slice(0, 200)}`);
          console.log(
            `${res.isError ? 'FAIL' : 'ok  '} ${course} <- ${file}\n     ${text.slice(0, 240)}${text.length > 240 ? ' …' : ''}`,
          );
        }
      }
      expect(failures, failures.join('\n')).toEqual([]);
    },
    20 * 60_000,
  );
});
