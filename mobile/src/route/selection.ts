/**
 * Linking the map's markers to the stops list, in both directions.
 *
 * The screen keeps one selected stop id and both views read it, so there is a
 * single source of truth rather than two that can disagree. The two functions
 * here are the only parts with any logic worth being wrong about; the rest is
 * wiring in `RouteScreen`.
 */

/** The minimum a stop needs for selection to be reconcilable. */
export interface SelectableStop {
  id: string;
}

/**
 * The selected id, or null if it is no longer on screen.
 *
 * Switching day or window replaces the whole stop set, and a held id that is
 * no longer in it would highlight nothing while the map had moved on. Derived
 * during render rather than cleared in an effect: an effect would repaint once
 * with the stale highlight still showing, and `react-hooks` is right to
 * complain about setting state from one.
 */
export function reconcileSelection(
  selectedId: string | null,
  stops: readonly SelectableStop[],
): string | null {
  if (selectedId === null) return null;
  return stops.some((s) => s.id === selectedId) ? selectedId : null;
}

/** Where a row sits in the scroll content, and what the viewport shows. */
export interface ScrollTargetInput {
  /** The row's offset from the top of the scroll content. */
  rowTop: number;
  rowHeight: number;
  /** Current scroll offset. */
  scrollY: number;
  /** Height of the visible part of the scroll view. */
  viewportHeight: number;
  /**
   * Breathing room above the row when it has to be scrolled into view, so it
   * does not land flush against the top edge looking like it was cut off.
   */
  margin?: number;
}

/**
 * The offset to scroll to in order to reveal a row, or null if it is already
 * fully visible.
 *
 * Null is the common case and the point of the function: tapping a marker
 * whose row is already in plain sight should highlight it and leave the list
 * alone. Scrolling a list that did not need scrolling loses the reader's place
 * for no benefit.
 *
 * A row taller than the viewport is aligned to its top — there is no offset
 * that shows all of it, and its start is the useful end.
 */
export function scrollTargetFor({
  rowTop,
  rowHeight,
  scrollY,
  viewportHeight,
  margin = 8,
}: ScrollTargetInput): number | null {
  // A viewport we have not measured yet. Declining to scroll is better than
  // guessing: the row may well be visible, and a wrong jump is more jarring
  // than a highlight the reader has to scroll to themselves.
  if (viewportHeight <= 0) return null;

  const rowBottom = rowTop + rowHeight;
  const viewTop = scrollY;
  const viewBottom = scrollY + viewportHeight;

  if (rowTop >= viewTop && rowBottom <= viewBottom) return null;

  // Above the viewport, or too tall to fit: put its top near the top edge.
  if (rowTop < viewTop || rowHeight >= viewportHeight) {
    return Math.max(0, rowTop - margin);
  }

  // Below the viewport: bring its bottom to the bottom edge, which moves the
  // list the least and keeps the surrounding rows in view for context.
  return Math.max(0, rowBottom + margin - viewportHeight);
}
