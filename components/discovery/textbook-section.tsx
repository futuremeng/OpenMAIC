'use client';

import { useSyncExternalStore, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { BookOpen, ChevronDown } from 'lucide-react';

/**
 * One textbook's group in the home library's root view: a quiet, collapsible
 * header (book glyph in 珞珈蓝, name, member count, chevron) over its course
 * tiles. The header follows the library's existing divider-line pattern —
 * hairline to the right, centered-left label — so the grouping reads as part
 * of the page, not an inserted panel.
 *
 * Low-disturbance by default: every group starts expanded (the tiles are right
 * there, as before), and a collapse decision persists per textbook name in
 * localStorage. localStorage is external state, so the collapse reads through
 * `useSyncExternalStore`: a server render always answers "expanded" and the
 * client swaps in the saved decision without a hydration mismatch.
 */
function collapsedStorageKey(textbook: string) {
  return `textbookSectionCollapsed:${textbook}`;
}

function readCollapsed(textbook: string): boolean {
  try {
    return localStorage.getItem(collapsedStorageKey(textbook)) === 'true';
  } catch {
    /* localStorage unavailable — stay expanded */
    return false;
  }
}

/** Process-wide listeners for the section's own localStorage writes. */
const collapseListeners = new Set<() => void>();
function subscribeCollapseChanges(onChange: () => void): () => void {
  collapseListeners.add(onChange);
  return () => collapseListeners.delete(onChange);
}

export function TextbookSection({
  textbook,
  courseCount,
  children,
}: {
  textbook: string;
  courseCount: number;
  /** The group's course grid. */
  children: ReactNode;
}) {
  const collapsed = useSyncExternalStore(
    subscribeCollapseChanges,
    () => readCollapsed(textbook),
    () => false,
  );

  const toggle = () => {
    try {
      localStorage.setItem(collapsedStorageKey(textbook), String(!collapsed));
    } catch {
      /* persistence is a nicety, not a requirement */
    }
    collapseListeners.forEach((listener) => listener());
  };

  return (
    <div data-testid="home-textbook-section" data-textbook={textbook}>
      <div className="flex w-full items-center gap-3 pt-2">
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={toggle}
          className="group/textbook flex items-center gap-2 text-[13px] text-muted-foreground/70 transition-colors hover:text-foreground/85 cursor-pointer"
        >
          <span className="inline-flex size-5 items-center justify-center rounded-md bg-indigo-500/10 text-indigo-700/90 dark:bg-indigo-400/15 dark:text-indigo-300 ring-1 ring-indigo-500/15 dark:ring-indigo-400/20">
            <BookOpen className="size-3" />
          </span>
          <span className="font-medium text-foreground/80 group-hover/textbook:text-foreground transition-colors truncate max-w-[240px]">
            {textbook}
          </span>
          <span className="text-[11px] tabular-nums opacity-60">{courseCount}</span>
          <motion.span
            animate={{ rotate: collapsed ? 0 : 180 }}
            transition={{ duration: 0.25, ease: 'easeInOut' }}
            className="inline-flex"
          >
            <ChevronDown className="size-3 opacity-60" />
          </motion.span>
        </button>
        <div className="flex-1 h-px bg-border/40" />
      </div>
      <AnimatePresence initial={false}>
        {!collapsed && (
          <motion.div
            initial={false}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.3, ease: [0.25, 0.1, 0.25, 1] }}
            className="overflow-hidden"
          >
            {children}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
