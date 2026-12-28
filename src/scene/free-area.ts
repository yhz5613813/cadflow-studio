/**
 * How far cards marked `data-covers` reach into a canvas host, in CSS pixels. A card spanning most of the width counts as covering the bottom.
 * A `hud` hangs from the top left corner and takes the left side or the top, whichever leaves the model more room.
 */
export function coveredArea(host: HTMLElement, overlaps?: (cover: DOMRect, rect: DOMRect) => boolean) {
  const rect = host.getBoundingClientRect(), width = Math.max(rect.width, 1), height = Math.max(rect.height, 1);
  let left = 0, right = 0, top = 0, bottom = 0, hud: DOMRect | undefined;
  for (const card of host.closest('.studio-stage')?.querySelectorAll<HTMLElement>('[data-covers]') ?? []) {
    const cover = card.getBoundingClientRect();
    if (!cover.width || cover.left >= rect.right || cover.top >= rect.bottom) continue;
    if (card.dataset.covers === 'hud') { if (cover.height) hud = cover; continue; }
    // A short inspector above the model does not reserve a full-height column.
    if (card.classList.contains('studio-card') && cover.width <= width * .7 &&
      (overlaps ? !overlaps(cover, rect) : cover.bottom < rect.top + height * .31 && cover.top < rect.top + height * .1)) continue;
    if (cover.width > width * 0.7) bottom = Math.max(bottom, Math.min(height * 0.7, rect.bottom - cover.top + 8));
    else if (card.dataset.covers === 'left') left = Math.max(left, cover.right - rect.left + 8);
    else right = Math.max(right, rect.right - cover.left + 8);
  }
  if (left + right > width * 0.8) left = right = 0;
  if (hud) {
    const side = Math.max(left, hud.right - rect.left + 8), above = hud.bottom - rect.top + 8;
    const beside = Math.min(width - side - right, height - bottom), below = Math.min(width - left - right, height - bottom - above);
    if (Math.max(beside, below) > Math.min(width, height) * .15) { if (beside >= below) left = side; else top = above; }
  }
  return { width, height, left, right, top, bottom, scale: height / Math.min(width - left - right, height - top - bottom) };
}
