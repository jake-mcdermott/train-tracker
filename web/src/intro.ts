/**
 * First-visit intro: three cards you click through, each with a small picture
 * drawn from the map's own pieces (train arrow, station markers, line colours,
 * panel styles), so they're sharp on any screen and follow light/dark mode.
 *
 * Shown once per browser after the map loads (never over a shared link or an
 * open panel); the "?" button under the zoom controls opens it again.
 */
import { LEGEND_TRAINS, stationIcon, TRAIN_SHAPE, trainIcon } from './glyphs.ts';

const SEEN_KEY = 'tt-intro-seen';
const seen = () => { try { return localStorage.getItem(SEEN_KEY) === '1'; } catch { return false; } };
const markSeen = () => { try { localStorage.setItem(SEEN_KEY, '1'); } catch { /* private mode */ } };

export interface IntroColours { dart: string; commuter: string; maynooth: string; kildare: string }

function slides(c: IntroColours) {
  return [
    {
      title: 'Follow a train',
      text: 'Tap a train to follow it and see its next stop.',
      art: `
        <div class="ix ix-follow">
          <div class="ix-track" style="--c:${c.dart}">
            <span class="ix-rail"></span>
            ${stationIcon()}
            <span class="ix-train">${trainIcon(0)}</span>
            ${stationIcon()}
          </div>
          <div class="ix-card">
            <span class="ix-label">Next stop</span>
            <span class="ix-row"><b>Pearse</b><span>in 2 min</span></span>
          </div>
        </div>`,
    },
    {
      title: 'See what’s leaving',
      text: 'Tap a station for its departures.',
      art: `
        <div class="ix ix-board">
          <div class="ix-station">${stationIcon({ pill: true })}<b>Connolly</b></div>
          <div class="ix-card">
            <span class="ix-dep" style="--c:${c.dart}"><span>14:32</span><i></i><b>Bray</b><em>3 min</em></span>
            <span class="ix-dep" style="--c:${c.maynooth}"><span>14:35</span><i></i><b>Maynooth</b><em>6 min</em></span>
            <span class="ix-dep" style="--c:${c.commuter}"><span>14:41</span><i></i><b>Drogheda</b><em>12 min</em></span>
          </div>
        </div>`,
    },
    {
      title: 'Trains on the map',
      text: 'Tap a train for its details, or a station name for its departures.',
      art: `
        <div class="ix ix-key">
          ${LEGEND_TRAINS.map((l) => `<span class="ix-keyrow"><span class="ix-sym">${l.marker}</span>${l.label}</span>`).join('')}
        </div>`,
    },
    {
      title: 'Don’t blame me',
      text: 'This all comes from Irish Rail’s live data, so if they get something wrong, it’ll be wrong here too. Trains between stations are a best guess.',
      art: `
        <div class="ix ix-caveat">
          <svg class="legend-marker ix-stale" viewBox="-13 -8 26 16" width="78" height="48" aria-hidden="true"><g class="train">${TRAIN_SHAPE}</g><g class="badge" transform="translate(9 -5)"><circle r="5.5"/><text y="3" text-anchor="middle">?</text></g></svg>
          <p class="t-issue">Irish Rail's data for this train looks wrong.</p>
        </div>`,
    },
  ];
}

let close: (() => void) | null = null;

export function openIntro(colours: IntroColours, opts: { force?: boolean } = {}) {
  if (close) return;
  if (!opts.force) {
    if (seen()) return;
    const q = new URLSearchParams(location.search);
    if (q.has('train') || q.has('station')) return; // came for something specific
    if (document.querySelector('.panel:not([hidden])')) return;
  }
  const all = slides(colours);
  let i = 0;

  const root = document.createElement('div');
  root.className = 'intro';
  root.innerHTML = `
    <div class="intro-card" role="dialog" aria-modal="true" aria-labelledby="intro-title">
      <div class="intro-art"></div>
      <h2 class="intro-title" id="intro-title"></h2>
      <p class="intro-text"></p>
      <div class="intro-foot">
        <div class="intro-dots" role="tablist" aria-label="Slides">${all.map((_, k) => `<button role="tab" aria-label="Slide ${k + 1}" data-k="${k}"></button>`).join('')}</div>
        <button class="intro-skip">Skip</button>
        <button class="intro-next"></button>
      </div>
    </div>`;
  document.body.appendChild(root);
  const art = root.querySelector<HTMLElement>('.intro-art')!;
  const title = root.querySelector<HTMLElement>('.intro-title')!;
  const text = root.querySelector<HTMLElement>('.intro-text')!;
  const next = root.querySelector<HTMLButtonElement>('.intro-next')!;
  const skip = root.querySelector<HTMLButtonElement>('.intro-skip')!;
  const dots = [...root.querySelectorAll<HTMLButtonElement>('.intro-dots button')];

  const show = (k: number) => {
    i = Math.max(0, Math.min(all.length - 1, k));
    const s = all[i]!;
    art.innerHTML = s.art;
    title.textContent = s.title;
    text.textContent = s.text;
    const last = i === all.length - 1;
    next.textContent = last ? 'Explore' : 'Next';
    skip.hidden = last;
    dots.forEach((d, k2) => d.setAttribute('aria-selected', String(k2 === i)));
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') close?.();
    else if (e.key === 'ArrowRight') show(i + 1);
    else if (e.key === 'ArrowLeft') show(i - 1);
  };
  close = () => {
    markSeen();
    document.removeEventListener('keydown', onKey);
    root.classList.remove('on');
    window.setTimeout(() => root.remove(), 250);
    close = null;
  };

  next.onclick = () => (i === all.length - 1 ? close?.() : show(i + 1));
  skip.onclick = () => close?.();
  dots.forEach((d) => { d.onclick = () => show(Number(d.dataset.k)); });
  root.addEventListener('click', (e) => { if (e.target === root) close?.(); }); // tap outside the card
  document.addEventListener('keydown', onKey);

  show(0);
  // Move focus in only when opened on purpose ("?"), so no focus ring greets a first-time visitor.
  requestAnimationFrame(() => { root.classList.add('on'); if (opts.force) next.focus({ preventScroll: true }); });
}
