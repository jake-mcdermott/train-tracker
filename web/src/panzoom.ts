/**
 * Minimal pan/zoom for an SVG via its viewBox: wheel/trackpad zoom at the
 * cursor, drag to pan, two-finger pinch (zooming and panning with the fingers),
 * and double-tap to zoom in on touch.
 */
export interface PanZoom {
  fit(): void;
  zoomBy(factor: number): void;
  /**
   * Bring a map point into view, zoomed in to at most `width` map units across,
   * centred in the part of the map not covered by a panel (insets in screen px).
   */
  centerOn(x: number, y: number, opts?: { width?: number; insetRight?: number; insetBottom?: number; animate?: boolean }): void;
}

type Box = { minX: number; minY: number; maxX: number; maxY: number };

/**
 * @param content what "fit" frames (the network)
 * @param limits  the world's edge: you can't zoom out much past it, and the
 *                view's centre can't leave it, so the map never drifts away
 */
export function attachPanZoom(svg: SVGSVGElement, content: Box, pad = 120, limits?: Box): PanZoom {
  let vb = { x: 0, y: 0, w: 1, h: 1 };
  const clamp = () => {
    if (!limits) return;
    const lw = limits.maxX - limits.minX, lh = limits.maxY - limits.minY;
    // Zoomed out no further than showing the whole land card (plus a little surround).
    const maxW = lw * 1.08, maxH = lh * 1.08;
    if (vb.w > maxW && vb.h > maxH) {
      const k = Math.max(maxW / vb.w, maxH / vb.h);
      const cx = vb.x + vb.w / 2, cy = vb.y + vb.h / 2;
      vb = { w: vb.w * k, h: vb.h * k, x: cx - (vb.w * k) / 2, y: cy - (vb.h * k) / 2 };
    }
    const cx = Math.min(limits.maxX, Math.max(limits.minX, vb.x + vb.w / 2));
    const cy = Math.min(limits.maxY, Math.max(limits.minY, vb.y + vb.h / 2));
    vb.x = cx - vb.w / 2;
    vb.y = cy - vb.h / 2;
  };
  // ── Drawing ──────────────────────────────────────────────────
  // Changing the viewBox redraws the whole map, which phones can't do 60 times
  // a second. So while a finger (or the wheel) is moving the map, the picture
  // already drawn is moved and scaled with a CSS transform instead, which the
  // graphics chip does for free; when the gesture ends, the map is redrawn
  // once at the new view and the transform removed.
  /** The screen box the map fills (its container: unaffected by the transform). */
  const rect = () => (svg.parentElement ?? svg).getBoundingClientRect();
  let drawn = { ...vb }; // the view the map was last actually drawn at
  let live = false;      // mid-gesture: show `vb` by transforming the `drawn` picture
  const commit = () => {
    svg.setAttribute('viewBox', `${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
    drawn = { ...vb };
    if (svg.classList.contains('gesturing')) { svg.style.transform = ''; svg.classList.remove('gesturing'); }
  };
  const apply = () => {
    clamp();
    if (!live) { commit(); return; }
    const r = rect();
    const k = drawn.w / vb.w;
    const tx = ((drawn.x - vb.x) / vb.w) * r.width;
    const ty = ((drawn.y - vb.y) / vb.h) * r.height;
    svg.classList.add('gesturing');
    svg.style.transform = `translate(${tx}px, ${ty}px) scale(${k})`;
  };
  const beginLive = () => { live = true; };
  const endLive = () => { if (live) { live = false; commit(); } };

  /** Screen px at the top covered by the floating header (CSS --bar-h), kept clear when fitting. */
  const topInset = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--bar-h')) || 0;
  const fit = () => {
    const r = rect();
    const top = Math.min(topInset(), r.height / 3);
    const cw = content.maxX - content.minX + pad * 2;
    const ch = content.maxY - content.minY + pad * 2;
    const scale = Math.max(cw / r.width, ch / (r.height - top));
    vb = { w: r.width * scale, h: r.height * scale, x: 0, y: 0 };
    vb.x = content.minX - pad - (vb.w - cw) / 2;
    // Centre in the area below the header.
    vb.y = content.minY - pad - (vb.h - top * scale - ch) / 2 - top * scale;
    apply();
  };

  const toSvg = (cx: number, cy: number) => {
    const r = rect();
    return { x: vb.x + ((cx - r.left) / r.width) * vb.w, y: vb.y + ((cy - r.top) / r.height) * vb.h };
  };

  /**
   * How far in you can go, in screen pixels per map unit. Phone: 2.5, so
   * station names grow to a comfortable reading size with a few stations still
   * in view. Mouse and trackpad: 5, for a close look at a junction.
   */
  const MAX_PX_PER_UNIT = window.matchMedia?.('(pointer: coarse)').matches ? 2.5 : 5;
  const zoomAt = (factor: number, cx: number, cy: number) => {
    const r = rect();
    const minW = r.width / MAX_PX_PER_UNIT, maxW = (content.maxX - content.minX + pad * 2) * 2.5;
    const newW = Math.min(maxW, Math.max(minW, vb.w / factor));
    const k = newW / vb.w;
    const p = toSvg(cx, cy);
    vb = { x: p.x - (p.x - vb.x) * k, y: p.y - (p.y - vb.y) * k, w: newW, h: vb.h * k };
    apply();
  };
  const panBy = (dxPx: number, dyPx: number) => {
    const r = rect();
    vb.x -= (dxPx / r.width) * vb.w;
    vb.y -= (dyPx / r.height) * vb.h;
    apply();
  };

  let wheelTimer = 0;
  svg.addEventListener('wheel', (e) => {
    e.preventDefault();
    beginLive();
    clearTimeout(wheelTimer);
    wheelTimer = window.setTimeout(endLive, 160); // redraw once scrolling pauses
    zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX, e.clientY);
  }, { passive: false });

  // ── Touch and mouse ──────────────────────────────────────────
  // Every finger is tracked wherever it lands (stations and trains included),
  // so a pinch over the busy city centre still works. A single finger only
  // starts panning once it has actually moved, so tapping a station or train
  // still opens it; a pan that started on one doesn't also "click" it.
  const pointers = new Map<number, { x: number; y: number }>();
  const MOVE_SLOP = 6; // px a finger can wobble and still count as a tap
  let start: { x: number; y: number } | null = null;
  let panning = false;
  let pinch: { dist: number; mx: number; my: number } | null = null;
  let suppressClick = false;
  let lastTap = { t: 0, x: 0, y: 0 };

  const pinchState = () => {
    const [a, b] = [...pointers.values()];
    return { dist: Math.hypot(a!.x - b!.x, a!.y - b!.y), mx: (a!.x + b!.x) / 2, my: (a!.y + b!.y) / 2 };
  };

  svg.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      start = { x: e.clientX, y: e.clientY };
      panning = false;
      suppressClick = false;
      // Empty map: take the pointer straight away. On a station, a train or a
      // link (the key's "public data"), wait until it moves, so a plain click
      // still reaches it.
      if (!(e.target as Element).closest('.train, .badge, .station, .label, a, button')) svg.setPointerCapture(e.pointerId);
    } else if (pointers.size === 2) {
      for (const id of pointers.keys()) if (!svg.hasPointerCapture(id)) try { svg.setPointerCapture(id); } catch { /* already released */ }
      pinch = pinchState();
      panning = false;
      suppressClick = true;
      beginLive();
      svg.classList.add('dragging');
    }
  });

  svg.addEventListener('pointermove', (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size >= 2 && pinch) {
      // Zoom by how far the fingers spread, about their midpoint, and move
      // the map with the midpoint, so the map stays under both fingers.
      const now = pinchState();
      panBy(now.mx - pinch.mx, now.my - pinch.my);
      if (pinch.dist) zoomAt(now.dist / pinch.dist, now.mx, now.my);
      pinch = now;
      return;
    }
    if (pointers.size !== 1 || !start) return;
    if (!panning) {
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < MOVE_SLOP) return;
      panning = true;
      suppressClick = true;
      beginLive();
      if (!svg.hasPointerCapture(e.pointerId)) try { svg.setPointerCapture(e.pointerId); } catch { /* gone */ }
      svg.classList.add('dragging');
    }
    panBy(e.clientX - prev.x, e.clientY - prev.y);
  });

  const end = (e: PointerEvent) => {
    if (!pointers.has(e.pointerId)) return;
    const wasTap = pointers.size === 1 && !panning && !pinch && e.type === 'pointerup';
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 1) {
      // Lifting one finger of a pinch: carry on panning with the other, without a jump.
      const [p] = [...pointers.values()];
      start = { x: p!.x, y: p!.y };
      panning = true;
    }
    if (!pointers.size) { svg.classList.remove('dragging'); panning = false; start = null; endLive(); }
    // Double-tap on empty map (touch): zoom in there.
    if (wasTap && e.pointerType === 'touch' && !(e.target as Element).closest('.train, .badge, .station, .label')) {
      const t = performance.now();
      if (t - lastTap.t < 320 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 30) {
        zoomAt(2, e.clientX, e.clientY);
        lastTap = { t: 0, x: 0, y: 0 };
      } else {
        lastTap = { t, x: e.clientX, y: e.clientY };
      }
    }
  };
  svg.addEventListener('pointerup', end);
  svg.addEventListener('pointercancel', end);
  // A drag or pinch that began on a station or train shouldn't also open it.
  svg.addEventListener('click', (e) => {
    if (suppressClick) { e.stopPropagation(); e.preventDefault(); suppressClick = false; }
  }, true);

  // Keep the current zoom on resize; just match the new aspect ratio.
  let first = true;
  // A centerOn asked for before the map has its first size (e.g. opening a
  // shared link) waits for it, rather than being undone by the first fit().
  let pendingCenter: (() => void) | null = null;
  new ResizeObserver(() => {
    if (first) { first = false; fit(); pendingCenter?.(); pendingCenter = null; return; }
    cancelFlight(); // a resize mid-glide (e.g. the phone's address bar) just stops it
    const r = rect();
    if (!r.width || !r.height) return;
    const cy = vb.y + vb.h / 2;
    vb.h = vb.w * (r.height / r.width);
    vb.y = cy - vb.h / 2;
    apply();
  }).observe(svg);

  // ── Flying: a short eased glide to a new view ──────────────
  // Redrawing the whole map every frame is too slow on phones (the glide
  // turns into a jump), so the flight moves the map as one finished picture
  // with a CSS transform, which the graphics chip animates, and redraws it
  // once at the destination. Grabbing the map, scrolling or zooming mid-flight
  // stops it where it is.
  let flight: { anim: Animation; from: typeof vb; W: number; H: number } | null = null;
  const FLY_MS = 650;
  const cancelFlight = () => {
    if (!flight) return;
    const { anim, from, W, H } = flight;
    flight = null;
    // Where the picture is right now, as a viewBox.
    const m = new DOMMatrixReadOnly(getComputedStyle(svg).transform === 'none' ? undefined : getComputedStyle(svg).transform);
    const k = m.a || 1;
    vb = { x: from.x + (-m.e / k / W) * from.w, y: from.y + (-m.f / k / H) * from.h, w: from.w / k, h: from.h / k };
    anim.cancel();
    svg.classList.remove('flying');
    apply();
  };
  function flyTo(to: typeof vb) {
    cancelFlight();
    endLive();
    const r = rect();
    const from = { ...vb };
    // Land where apply() would put it (the map's edges still apply).
    vb = to; clamp(); const dest = { ...vb }; vb = from;
    const k = from.w / dest.w;
    const tx = ((from.x - dest.x) / dest.w) * r.width;
    const ty = ((from.y - dest.y) / dest.h) * r.height;
    svg.classList.add('flying');
    const anim = svg.animate(
      [{ transform: 'translate(0px, 0px) scale(1)' }, { transform: `translate(${tx}px, ${ty}px) scale(${k})` }],
      { duration: FLY_MS, easing: 'cubic-bezier(0.65, 0, 0.35, 1)', fill: 'forwards' },
    );
    flight = { anim, from, W: r.width, H: r.height };
    anim.onfinish = () => {
      if (flight?.anim !== anim) return;
      flight = null;
      vb = dest;
      apply();
      anim.cancel();
      svg.classList.remove('flying');
    };
  }
  svg.addEventListener('pointerdown', cancelFlight, { capture: true });
  svg.addEventListener('wheel', cancelFlight, { passive: true, capture: true });

  return {
    fit() { cancelFlight(); fit(); },
    centerOn(x, y, opts = {}) {
      if (first) { pendingCenter = () => this.centerOn(x, y, { ...opts, animate: false }); return; }
      const r = rect();
      const w = Math.min(vb.w, opts.width ?? 1400);
      const k = w / vb.w;
      const h = vb.h * k;
      const perPx = w / r.width;
      // Centre of the visible area, shifted away from whatever covers the map.
      const dx = ((opts.insetRight ?? 0) / 2) * perPx;
      const dy = ((opts.insetBottom ?? 0) / 2) * perPx;
      const to = { x: x - w / 2 + dx, y: y - h / 2 + dy, w, h };
      if (!opts.animate || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        cancelFlight();
        vb = to;
        apply();
        return;
      }
      flyTo(to);
    },
    zoomBy(f) {
      cancelFlight();
      const r = rect();
      zoomAt(f, r.left + r.width / 2, r.top + r.height / 2);
    },
  };
}
