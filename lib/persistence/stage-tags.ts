/**
 * Per-course tags for the library listing, as the Runtime's `listCourses`
 * serves them.
 *
 * A course's tags live inside its PBL scene payload —
 * `document_scenes.data.content.projectV2.tags`, a jsonb string array the
 * generation/import path writes there. The course title on `document_stages`
 * carries no of them, and `listDocuments` deliberately never decodes scene
 * content, so the home listing reads the tags straight off the scene rows
 * here instead: one query over the listed ids, best-effort for the route
 * (a tags read that fails must not fail the course list itself).
 */
import type { Queryable } from '@openmaic/storage/document/pg';

interface StageTagRow extends Record<string, unknown> {
  stage_id: string;
  tag: string;
}

/**
 * Tags per listed course, `Record<stageId, string[]>`. Courses without a
 * tag-bearing PBL scene are simply absent from the map — the caller treats
 * "absent" and "empty" alike. Order is first-appearance, duplicates dropped,
 * so a course's first tag stays its primary label.
 */
export async function listStageTags(
  queryable: Queryable,
  stageIds: readonly string[],
): Promise<Record<string, string[]>> {
  const ids = [...new Set(stageIds)];
  if (ids.length === 0) return {};
  const result = await queryable.query<StageTagRow>(
    `SELECT sub.stage_id AS stage_id, sub.tag AS tag
       FROM (SELECT scenes.stage_id,
                    tags.value #>> '{}' AS tag,
                    tags.ord
                FROM document_scenes AS scenes
                CROSS JOIN LATERAL jsonb_array_elements(
                  scenes.data->'content'->'projectV2'->'tags')
                  WITH ORDINALITY AS tags(value, ord)
               WHERE scenes.stage_id = ANY($1::text[])
                 AND jsonb_typeof(scenes.data->'content'->'projectV2'->'tags') = 'array') AS sub
       ORDER BY sub.stage_id ASC, sub.ord ASC`,
    [ids],
  );
  const byStage = new Map<string, string[]>();
  for (const row of result.rows) {
    const tag = row.tag?.trim();
    if (!tag) continue;
    const tags = byStage.get(row.stage_id) ?? [];
    if (!tags.includes(tag)) tags.push(tag);
    byStage.set(row.stage_id, tags);
  }
  return Object.fromEntries(byStage);
}
