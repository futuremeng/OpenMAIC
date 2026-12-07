/**
 * Contract gate for the course data kept OUTSIDE this repo, in the
 * sibling OpenMAICData project (one directory per course). Skipped when
 * that checkout is not present (CI, other machines): the courses are data,
 * this test only proves they still pass the contract the runtime reads.
 */
import { existsSync, readFileSync } from 'node:fs';
import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isPBLProjectV2 } from '@/lib/pbl/v2/types';

const DATA_ROOT = process.env.OPENMAICDATA_DIR ?? '../OpenMAICData';

const courseFiles = existsSync(DATA_ROOT)
  ? readdirSync(DATA_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .flatMap((entry) => {
        const course = `${DATA_ROOT}/${entry.name}/course.json`;
        return existsSync(course) ? [course] : [];
      })
  : [];

describe.runIf(courseFiles.length > 0)('OpenMAICData course documents', () => {
  for (const file of courseFiles) {
    it(`${file.split('/').slice(-2, -1)[0]} passes the PBLProjectV2 contract`, () => {
      const doc = JSON.parse(readFileSync(file, 'utf8'));
      expect(isPBLProjectV2(doc)).toBe(true);
    });
  }
});
