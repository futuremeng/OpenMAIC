/**
 * Home library's textbook grouping and course-derived prompt examples.
 *
 * The course's textbook comes from its metadata, never hard-coded: the library
 * listing carries each course's tags (its first tag is the primary label — the
 * textbook for an imported course), and a course without one simply has no
 * group and keeps its place in the unfiled grid.
 *
 * The composer's placeholder examples come from the same listing: real course
 * titles double as "what you could ask for" examples, so the hint reflects the
 * library instead of a static generic example set.
 */
import type { StageListItem } from '@/lib/utils/stage-storage';

/** The course's primary label tag: the first non-empty tag, or undefined. */
export function textbookTagOf(tags: readonly string[] | undefined): string | undefined {
  if (!tags) return undefined;
  for (const tag of tags) {
    const trimmed = typeof tag === 'string' ? tag.trim() : '';
    if (trimmed) return trimmed;
  }
  return undefined;
}

/** One textbook's courses, in the order the listing served them. */
export interface TextbookGroup {
  textbook: string;
  courses: StageListItem[];
}

export interface TextbookGrouping {
  /** Textbook groups, in first-appearance order of their textbook across the input. */
  groups: TextbookGroup[];
  /** Courses with no textbook tag, in input order — they keep their place. */
  untagged: StageListItem[];
}

/**
 * Split courses into textbook groups. Group order follows first appearance in
 * `classrooms` (the listing is updatedAt-desc, so the most recently touched
 * textbook leads); membership keeps the listing's order within each group.
 */
export function groupClassroomsByTextbook(classrooms: readonly StageListItem[]): TextbookGrouping {
  const byTextbook = new Map<string, StageListItem[]>();
  const untagged: StageListItem[] = [];
  for (const course of classrooms) {
    const textbook = textbookTagOf(course.tags);
    if (!textbook) {
      untagged.push(course);
      continue;
    }
    const members = byTextbook.get(textbook);
    if (members) members.push(course);
    else byTextbook.set(textbook, [course]);
  }
  const groups: TextbookGroup[] = [];
  for (const [textbook, courses] of byTextbook) groups.push({ textbook, courses });
  return { groups, untagged };
}

/**
 * Up to 3 example topics picked from real course titles for the composer's
 * placeholder: a stable draw per call site memoization, shuffled so successive
 * page loads rotate the hints. Empty when the library has no titled course —
 * the caller then keeps its static generic examples.
 */
export function pickLibraryExamples(
  courseNames: readonly (string | undefined)[],
  random: () => number = Math.random,
): string[] {
  const seen = new Set<string>();
  const titles: string[] = [];
  for (const name of courseNames) {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    titles.push(trimmed);
  }
  if (titles.length === 0) return [];
  // Fisher-Yates with the injected source, then take up to 3 (at least 2 when
  // there are at least 2 to draw from).
  const shuffled = [...titles];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled.slice(0, Math.min(3, shuffled.length));
}
