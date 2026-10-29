import { reconcileSelection, scrollTargetFor } from './selection';

describe('reconcileSelection', () => {
  const stops = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

  it('keeps a selection that is still in the list', () => {
    expect(reconcileSelection('b', stops)).toBe('b');
  });

  // The case this function exists for: switching day or window replaces the
  // stop set, and a held id from the previous one would highlight nothing.
  it('drops a selection that is no longer in the list', () => {
    expect(reconcileSelection('z', stops)).toBeNull();
  });

  it('drops a selection when the list becomes empty', () => {
    expect(reconcileSelection('a', [])).toBeNull();
  });

  it('passes null through', () => {
    expect(reconcileSelection(null, stops)).toBeNull();
  });
});

describe('scrollTargetFor', () => {
  // 260 is the real panel height, so these are the proportions on the device
  // rather than round numbers chosen to make the maths easy.
  const viewportHeight = 260;

  // The point of the whole function: a row already in plain sight is left
  // alone. Scrolling a list that did not need it loses the reader's place.
  it('returns null when the row is fully visible', () => {
    expect(
      scrollTargetFor({ rowTop: 100, rowHeight: 24, scrollY: 0, viewportHeight }),
    ).toBeNull();
  });

  it('returns null when the row sits exactly against the bottom edge', () => {
    expect(
      scrollTargetFor({ rowTop: 236, rowHeight: 24, scrollY: 0, viewportHeight }),
    ).toBeNull();
  });

  it('returns null when the row sits exactly against the top edge', () => {
    expect(
      scrollTargetFor({ rowTop: 300, rowHeight: 24, scrollY: 300, viewportHeight }),
    ).toBeNull();
  });

  // Below the fold: move the least that reveals it, keeping the rows above in
  // view for context.
  it('scrolls down just enough to reveal a row below the viewport', () => {
    expect(scrollTargetFor({ rowTop: 400, rowHeight: 24, scrollY: 0, viewportHeight })).toBe(
      400 + 24 + 8 - 260,
    );
  });

  it('scrolls up to a row above the viewport, leaving a margin', () => {
    expect(scrollTargetFor({ rowTop: 100, rowHeight: 24, scrollY: 300, viewportHeight })).toBe(
      100 - 8,
    );
  });

  it('never returns a negative offset', () => {
    expect(scrollTargetFor({ rowTop: 2, rowHeight: 24, scrollY: 50, viewportHeight })).toBe(0);
  });

  // No offset shows all of an over-tall row, so its top is the useful end.
  it('aligns a row taller than the viewport to its top', () => {
    expect(scrollTargetFor({ rowTop: 500, rowHeight: 400, scrollY: 0, viewportHeight })).toBe(
      500 - 8,
    );
  });

  // Before the first layout pass the viewport height is 0. Guessing would be
  // worse than declining: the row may already be visible.
  it('declines to scroll before the viewport has been measured', () => {
    expect(scrollTargetFor({ rowTop: 400, rowHeight: 24, scrollY: 0, viewportHeight: 0 })).toBeNull();
  });

  it('honours a custom margin', () => {
    expect(
      scrollTargetFor({ rowTop: 100, rowHeight: 24, scrollY: 300, viewportHeight, margin: 20 }),
    ).toBe(80);
  });
});
