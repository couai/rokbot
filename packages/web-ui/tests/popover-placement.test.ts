import { describe, expect, it } from 'vitest';
import { resolvePopoverPlacement } from '../src/lib/popover-placement';

describe('resolvePopoverPlacement', () => {
  const container = { containerTop: 44, containerBottom: 748 };

  it('opens down when there is room below the anchor', () => {
    const p = resolvePopoverPlacement({ ...container, anchorTop: 60, anchorBottom: 96, menuHeight: 173 });
    expect(p).toBe('down');
  });

  it('opens up when the anchor sits near the bottom of the container', () => {
    const p = resolvePopoverPlacement({ ...container, anchorTop: 680, anchorBottom: 716, menuHeight: 173 });
    expect(p).toBe('up');
  });

  it('does not open up from the top of the list (the reported bug)', () => {
    // single/first section at the very top of the scroll container
    const p = resolvePopoverPlacement({ ...container, anchorTop: 48, anchorBottom: 84, menuHeight: 173 });
    expect(p).toBe('down');
  });

  it('picks the roomier side when neither side fits', () => {
    const p = resolvePopoverPlacement({
      containerTop: 0,
      containerBottom: 200,
      anchorTop: 60,
      anchorBottom: 96,
      menuHeight: 173,
    });
    // above: 60 - 0 - 4 = 56 ; below: 200 - 96 - 4 = 100 -> down
    expect(p).toBe('down');
  });

  it('honours the gap option', () => {
    // exact fit with gap 4 would be 96 + 4 + 100 = 200 -> fits; with gap 10 it does not
    const fits = resolvePopoverPlacement({
      containerTop: 0, containerBottom: 200, anchorTop: 60, anchorBottom: 96, menuHeight: 100, gap: 4,
    });
    expect(fits).toBe('down');
    const notFits = resolvePopoverPlacement({
      containerTop: 0, containerBottom: 200, anchorTop: 60, anchorBottom: 96, menuHeight: 100, gap: 10,
    });
    // below: 200-96-10=94 < 100 ; above: 60-0-10=50 -> roomier is down
    expect(notFits).toBe('down');
  });
});
