import { describe, expect, it } from 'vitest';

import { listStageTags } from '@/lib/persistence/stage-tags';
import type { Queryable } from '@openmaic/storage/document/pg';

function mockQueryable(rows: { stage_id: string; tag: string }[]): {
  queryable: Queryable;
  captured: { sql: string; params: unknown[] };
} {
  const captured = { sql: '', params: [] as unknown[] };
  const queryable = {
    query: async (sql: string, params: unknown[]) => {
      captured.sql = sql;
      captured.params = params;
      return { rows, rowCount: rows.length };
    },
  } as unknown as Queryable;
  return { queryable, captured };
}

describe('listStageTags', () => {
  it("reads a course's tags off its PBL scene payload, in order", async () => {
    const { queryable, captured } = mockQueryable([
      { stage_id: 'daoyan', tag: '出版学基础教程' },
      { stage_id: 'daoyan', tag: '武汉大学' },
      { stage_id: 'daoyan', tag: '导言' },
      { stage_id: 'rjjw-ch01', tag: '大学生人际交往的艺术与智慧' },
    ]);
    const result = await listStageTags(queryable, ['daoyan', 'rjjw-ch01']);
    expect(result).toEqual({
      daoyan: ['出版学基础教程', '武汉大学', '导言'],
      'rjjw-ch01': ['大学生人际交往的艺术与智慧'],
    });
    // The ids reach the query as one parameter, deduped.
    expect(captured.params).toEqual([['daoyan', 'rjjw-ch01']]);
    // Only the tag-bearing PBL scenes qualify.
    expect(captured.sql).toContain(
      "jsonb_typeof(scenes.data->'content'->'projectV2'->'tags') = 'array'",
    );
  });

  it('asks nothing and answers nothing for an empty listing', async () => {
    const { queryable, captured } = mockQueryable([]);
    expect(await listStageTags(queryable, [])).toEqual({});
    expect(captured.sql).toBe('');
  });

  it('drops a course with no tag-bearing scene, blanks and duplicates', async () => {
    const { queryable } = mockQueryable([
      { stage_id: 'tagged', tag: '  出版学基础教程 ' },
      { stage_id: 'tagged', tag: '出版学基础教程' },
      { stage_id: 'tagged', tag: '导言' },
      { stage_id: 'blank', tag: '   ' },
    ]);
    expect(await listStageTags(queryable, ['tagged', 'blank'])).toEqual({
      tagged: ['出版学基础教程', '导言'],
    });
  });
});
