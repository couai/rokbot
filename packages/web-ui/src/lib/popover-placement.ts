/**
 * Placement helper for popovers anchored to an element inside a scrollable
 * container (e.g. the section "..." menu in the sidebar).
 *
 * Picks the side that actually has room instead of guessing from the list
 * index: an `absolute` popover inside an `overflow-y-auto` container is clipped
 * by the container bounds, so opening "up" from the first item loses the top of
 * the menu.
 */
export type PopoverPlacement = 'down' | 'up';

export interface PopoverPlacementInput {
  /** Top edge of the anchor element, in viewport px. */
  anchorTop: number;
  /** Bottom edge of the anchor element, in viewport px. */
  anchorBottom: number;
  /** Top edge of the scroll container, in viewport px. */
  containerTop: number;
  /** Bottom edge of the scroll container, in viewport px. */
  containerBottom: number;
  /** Height of the popover, in px. */
  menuHeight: number;
  /** Gap between anchor and popover, in px (default 4). */
  gap?: number;
}

export function resolvePopoverPlacement(input: PopoverPlacementInput): PopoverPlacement {
  const gap = input.gap ?? 4;
  const spaceBelow = input.containerBottom - input.anchorBottom - gap;
  const spaceAbove = input.anchorTop - input.containerTop - gap;
  if (spaceBelow >= input.menuHeight) return 'down';
  if (spaceAbove >= input.menuHeight) return 'up';
  // Neither side fits: pick the roomier one and let it clip there.
  return spaceAbove > spaceBelow ? 'up' : 'down';
}
