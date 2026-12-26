/** The slides of a PowerPoint file as the pages of a course, their notes as narration. */
import { stripImportedSizing, type Slide } from '@openmaic/dsl';

import { stripTags } from '@/lib/server/agent-runtime/course-edit/apply';
import type { Action, SpeechAction } from '@/lib/types/action';
import type { SceneOutline } from '@/lib/types/generation';
import type { Scene, SlideContent } from '@/lib/types/stage';

/**
 * Decoded named/numeric HTML entities in one pass. `&amp;` is resolved by the
 * same single pass, so a literal `&amp;nbsp;` decodes to the visible text
 * `&nbsp;` instead of a second round of `&nbsp;` decoding. Numeric references
 * come back as code points, keeping `&#160;` (nbsp) out of a title.
 */
function decodeHtmlEntities(html: string): string {
  return html.replace(
    /&(nbsp|amp|lt|gt|quot|apos|#\d+|#[xX][0-9a-fA-F]+);/g,
    (_m, entity: string) => {
      switch (entity.toLowerCase()) {
        case 'nbsp':
          return '\u00a0';
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        default:
          break;
      }
      const code =
        entity[1] === 'x' || entity[1] === 'X'
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : _m;
    },
  );
}

/**
 * Title text for one element: tags out, entities and whitespace normalized.
 * Parser output routinely pads empty runs with `&nbsp;` entities, which
 * survive tag stripping as a non-empty string — without this normalization an
 * `&nbsp;`-only leading element became the whole page title.
 */
function titleTextOf(html: string): string {
  return (
    decodeHtmlEntities(stripTags(html))
      // `\s` covers the decoded \u00a0, so padded runs collapse and trim away.
      .replace(/\s+/g, ' ')
      .trim()
  );
}

export function titleFromSlide(slide: Slide, index: number): string {
  for (const element of slide.elements ?? []) {
    const rec = element as {
      type?: string;
      content?: string;
      text?: { content?: string };
    };
    let text = '';
    if (rec.type === 'text') text = titleTextOf(rec.content ?? '');
    else if (rec.type === 'shape') text = titleTextOf(rec.text?.content ?? '');
    if (text) return text.slice(0, 80);
  }
  const notes = decodeHtmlEntities(slide.script ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (notes) return notes.slice(0, 80);
  return `Slide ${index + 1}`;
}

function pageIdFor(seq: number): string {
  return `p${seq}`;
}

function sceneIdFor(outlineId: string, order: number): string {
  const raw = outlineId.replace(/[^\w-]/g, '');
  return `scene-${raw || `o${order}`}`;
}

function speechFromNotes(sceneId: string, notes: string | undefined): Action[] {
  const text = notes?.replace(/\s+/g, ' ').trim();
  if (!text) return [];
  return [
    {
      id: `speech-${sceneId}`,
      type: 'speech',
      text,
    } satisfies SpeechAction,
  ];
}

export function slidesToScenes(
  slides: Slide[],
  stageId: string,
  options: { firstOrder?: number; firstPageSeq?: number } = {},
): { scenes: Scene[]; outlines: SceneOutline[] } {
  // firstOrder is the order of the first imported scene (1 for a fresh stage,
  // max+1 for an append, atOrder for an insertion). firstPageSeq is the first
  // page id in the stage-wide sequence (`p<seq>`): it stays unique across the
  // whole document even when an insertion puts the imported pages between
  // existing ones, so scene/outline ids never collide after a shift.
  const firstOrder = options.firstOrder ?? 1;
  const firstPageSeq = options.firstPageSeq ?? firstOrder;
  const scenes: Scene[] = [];
  const outlines: SceneOutline[] = [];
  slides.forEach((slide, index) => {
    const order = firstOrder + index;
    const pageSeq = firstPageSeq + index;
    const outlineId = pageIdFor(pageSeq);
    const sceneId = sceneIdFor(outlineId, order);
    const title = titleFromSlide(slide, index);
    const canvas: Slide = {
      ...slide,
      elements: slide.elements.map(stripImportedSizing),
      id: slide.id || `slide-${outlineId}`,
    };
    const content: SlideContent = { type: 'slide', canvas };
    scenes.push({
      id: sceneId,
      stageId,
      order,
      title,
      type: 'slide',
      outlineId,
      content,
      actions: speechFromNotes(sceneId, slide.script),
    } as Scene);
    outlines.push({
      id: outlineId,
      order,
      title,
      type: 'slide',
      description: title,
      keyPoints: [],
    });
  });
  return { scenes, outlines };
}
