/**
 * The train and station panels are "sheets":
 *  - desktop: a full-height sidebar that slides in from the right
 *  - phone (≤ 640px): a full-width sheet that slides up from the bottom. It
 *    opens half-way; drag the handle up to expand, down to collapse or close.
 *
 * The panel element keeps its `hidden` attribute while closed (so it's out of
 * the tab order); `.open` drives the slide, `.expanded` the full-height state.
 */
const MOBILE = window.matchMedia('(max-width: 640px)');
const SLIDE_MS = 320;

export interface Sheet {
  show(): void;
  hide(): void;
  /** Phone only: pull the sheet up to full height (or back to half). */
  expand(on: boolean): void;
  /**
   * Phone only: drop to a short bar showing just the top of the panel, down to
   * `keep` (null: back to normal), leaving the map free to tap.
   */
  peek(keep: HTMLElement | null): void;
}

export function attachSheet(root: HTMLElement, onDismiss: () => void): Sheet {
  const grab = document.createElement('div');
  grab.className = 'sheet-grab';
  grab.setAttribute('aria-hidden', 'true');
  root.prepend(grab);

  let hideTimer: number | undefined;

  function show() {
    clearTimeout(hideTimer);
    const wasOpen = root.classList.contains('open');
    root.hidden = false;
    if (!wasOpen) {
      root.classList.remove('expanded');
      // Next frame, so the slide-in transition runs from the closed position.
      requestAnimationFrame(() => requestAnimationFrame(() => root.classList.add('open')));
    }
  }

  function hide() {
    if (root.hidden) return;
    root.classList.remove('open', 'expanded', 'peek');
    root.style.transform = '';
    clearTimeout(hideTimer);
    hideTimer = window.setTimeout(() => { if (!root.classList.contains('open')) root.hidden = true; }, SLIDE_MS);
  }

  // ── Phone: drag the top of the sheet ──────────────────────────
  // Snap points are measured from the sheet's own height, so they work
  // whatever the content.
  let drag: { y0: number; base: number; t0: number; id: number } | null = null;
  const offsetNow = () => {
    const m = new DOMMatrixReadOnly(getComputedStyle(root).transform);
    return m.m42;
  };
  const halfOffset = () => root.offsetHeight * 0.45;

  const dragZone = (e: PointerEvent) =>
    MOBILE.matches && !!(e.target as Element).closest('.sheet-grab, .t-head, .b-head, .t-photo') && !(e.target as Element).closest('button, a, select, input, label');

  root.addEventListener('pointerdown', (e) => {
    if (!dragZone(e)) return;
    e.preventDefault(); // no text selection or native image drag (which would cancel the gesture)
    drag = { y0: e.clientY, base: offsetNow(), t0: performance.now(), id: e.pointerId };
    root.setPointerCapture(e.pointerId);
    root.classList.add('dragging');
  });
  root.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const y = Math.max(0, drag.base + (e.clientY - drag.y0));
    root.style.transform = `translateY(${y}px)`;
  });
  const end = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (e.type === 'pointercancel') {
      // The browser took the gesture over: snap back to where it was.
      drag = null;
      root.classList.remove('dragging');
      root.style.transform = '';
      return;
    }
    const dy = e.clientY - drag.y0;
    const y = Math.max(0, drag.base + dy);
    const v = dy / Math.max(1, performance.now() - drag.t0); // px per ms, + is downwards
    drag = null;
    root.classList.remove('dragging');
    root.style.transform = '';
    if (Math.abs(dy) < 4) return; // a tap, not a drag
    const half = halfOffset();
    if (v > 0.6 || y > half + (root.offsetHeight - half) * 0.4) { onDismiss(); return; }
    // Flick up, or past the midpoint between half and full → expand.
    root.classList.toggle('expanded', v < -0.4 || y < half / 2);
  };
  root.addEventListener('dragstart', (e) => { if (MOBILE.matches) e.preventDefault(); });
  root.addEventListener('pointerup', end);
  root.addEventListener('pointercancel', end);

  // Scrolling the list while half-open expands the sheet first.
  root.addEventListener('wheel', () => { if (MOBILE.matches && root.classList.contains('open')) root.classList.add('expanded'); }, { passive: true });
  root.addEventListener('touchmove', (e) => {
    if (!MOBILE.matches || drag || root.classList.contains('expanded')) return;
    if ((e.target as Element).closest('.t-stops, .b-list')) root.classList.add('expanded');
  }, { passive: true });

  return {
    show, hide,
    expand(on) { if (MOBILE.matches && root.classList.contains('open')) root.classList.toggle('expanded', on); },
    peek(keep) {
      if (!keep) { root.classList.remove('peek'); return; }
      if (!MOBILE.matches) return;
      root.classList.add('peek');
      // Measure once the compact layout applies: everything down to `keep` stays on screen.
      requestAnimationFrame(() => {
        if (!root.classList.contains('peek')) return;
        root.style.setProperty('--peek', `${keep.offsetTop + keep.offsetHeight + 12}px`);
      });
    },
  };
}
