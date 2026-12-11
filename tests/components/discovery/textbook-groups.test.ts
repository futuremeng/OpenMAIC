// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { TextbookSection } from '@/components/discovery/textbook-section';
import {
  groupClassroomsByTextbook,
  pickLibraryExamples,
  textbookTagOf,
} from '@/lib/utils/textbook';
import type { StageListItem } from '@/lib/utils/stage-storage';

function course(id: string, name: string, tags?: string[]): StageListItem {
  return {
    id,
    name,
    sceneCount: 1,
    createdAt: 1,
    updatedAt: 1,
    ...(tags ? { tags } : {}),
  };
}

describe('textbookTagOf', () => {
  it('takes the first non-empty tag as the primary label', () => {
    expect(textbookTagOf(['出版学基础教程', '武汉大学', '导言'])).toBe('出版学基础教程');
    expect(textbookTagOf(['  ', ' 珞珈蓝 ', 'x'])).toBe('珞珈蓝');
  });

  it('has no label without a usable tag', () => {
    expect(textbookTagOf(undefined)).toBeUndefined();
    expect(textbookTagOf([])).toBeUndefined();
    expect(textbookTagOf(['', '  '])).toBeUndefined();
  });
});

describe('groupClassroomsByTextbook', () => {
  it('groups by first-appearance order and keeps listing order within a group', () => {
    const a = course('a', '导言', ['出版学基础教程', '武汉大学']);
    const b = course('b', '第一章', ['大学生人际交往的艺术与智慧']);
    const c = course('c', '第四章', ['出版学基础教程', '武汉大学']);
    const result = groupClassroomsByTextbook([a, b, c]);
    expect(result.groups.map((g) => g.textbook)).toEqual([
      '出版学基础教程',
      '大学生人际交往的艺术与智慧',
    ]);
    expect(result.groups[0]!.courses.map((x) => x.id)).toEqual(['a', 'c']);
    expect(result.untagged).toEqual([]);
  });

  it('collects no-tag courses as untagged, in input order', () => {
    const plain = course('p', '无标签课');
    const blanked = course('b', '空标签课', ['']);
    const tagged = course('t', '有标签课', ['出版学基础教程']);
    const result = groupClassroomsByTextbook([plain, tagged, blanked]);
    expect(result.groups.map((g) => g.textbook)).toEqual(['出版学基础教程']);
    expect(result.untagged.map((x) => x.id)).toEqual(['p', 'b']);
  });
});

describe('pickLibraryExamples', () => {
  it('draws up to 3 examples from real titles', () => {
    const names = ['甲课', '乙课', '丙课', '丁课', '戊课'];
    const drawn = pickLibraryExamples(names, () => 0);
    expect(drawn.length).toBe(3);
    for (const title of drawn) expect(names).toContain(title);
  });

  it('dedupes and trims before drawing', () => {
    const drawn = pickLibraryExamples(['  甲课 ', '甲课', '', undefined], () => 0.5);
    expect(drawn).toEqual(['甲课']);
  });

  it('falls back to nothing when the library has no titled course', () => {
    expect(pickLibraryExamples([], () => 0)).toEqual([]);
    expect(pickLibraryExamples([undefined, '  '], () => 0)).toEqual([]);
  });

  it('rotates the draw across calls (random source)', () => {
    const names = ['甲课', '乙课', '丙课'];
    const first = pickLibraryExamples(names, () => 0);
    const second = pickLibraryExamples(names, () => 0.99);
    expect(first).not.toEqual(second);
  });
});

describe('TextbookSection', () => {
  function render(props: { textbook: string; courseCount: number }) {
    const host = document.createElement('div');
    host.innerHTML = renderToString(
      createElement(
        TextbookSection,
        props as { textbook: string; courseCount: number; children: ReactNode },
        createElement('div', { 'data-testid': 'group-grid' }, 'tiles'),
      ),
    );
    return host;
  }

  it('shows the textbook name and member count, expanded by default', () => {
    const host = render({ textbook: '出版学基础教程', courseCount: 10 });
    const section = host.querySelector('[data-testid="home-textbook-section"]')!;
    expect(section.getAttribute('data-textbook')).toBe('出版学基础教程');
    const button = section.querySelector('button')!;
    expect(button.textContent).toContain('出版学基础教程');
    expect(button.textContent).toContain('10');
    expect(button.getAttribute('aria-expanded')).toBe('true');
    // Expanded on first paint: the tiles are there without waiting for scripts.
    expect(host.querySelector('[data-testid="group-grid"]')).not.toBeNull();
    expect(section.querySelector('svg.lucide-book-open')).not.toBeNull();
  });
});
