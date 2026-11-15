import type { MovementsResponse, Network, StopTime, Train } from '@tt/shared';
import { shownIssues } from '@tt/shared';
import { clock, esc, lateClass, shortName } from './format.ts';
import { lastEvent, STOCK_NAME, stockFor, trainKind, type Stock } from './describe.ts';
import { attachSheet } from './sheet.ts';
import { SHARE_ICON, shareCurrent, toast } from './share.ts';
import { AlarmError, alarmFor, clearAlarm, forgetAlarm, onAlarmsChange, setAlarm } from './alarm.ts';
import { api, BASE } from './base.ts';
import { BELL_ICON, CLOSE_ICON, stationIcon, trainIcon } from './glyphs.ts';

/**
 * Train panel, drawn as a slice of the map: where it's going and whether it's
 * late, the next stop and when, then the line ahead with the map's own station
 * markers and the train's arrow on it. Timetable from
 * /api/trains/:code/movements (refreshed every 30 s).
 */
export interface PanelDeps {
  root: HTMLElement;
  net: Network;
  getTrain(code: string): Train | undefined;
  lineFor(code: string): { name: string; colour: string } | undefined;
  /** Whether the map draws this station as a pill (an interchange, or where lines run side by side). */
  isPill?(nodeId: string): boolean;
  onChange(code: string | null): void;
  /** Called when a train's timetable loads, so the map can refine its route. */
  onStops?(code: string, stops: StopTime[]): void;
}

type Stops = StopTime[] | 'loading' | 'none';

// Stop lists already fetched, by train and day, shared by every panel: a train opened
// again shows its stops at once (and refreshes them behind), and a fetch started early
// by prefetch() (a finger touching the train) is picked up rather than repeated.
const stopsCache = new Map<string, { at: number; stops: StopTime[] | 'none' }>();
const stopsInflight = new Map<string, Promise<StopTime[] | 'none'>>();
const stopsKey = (code: string, date: string | undefined) => `${code}|${date ?? ''}`;

/** A train's stops: the saved copy if younger than maxAgeMs, else fetched (once, however many ask). */
function fetchStops(code: string, date: string | undefined, maxAgeMs = 0): Promise<StopTime[] | 'none'> {
  const k = stopsKey(code, date);
  const hit = stopsCache.get(k);
  if (hit && Date.now() - hit.at < maxAgeMs) return Promise.resolve(hit.stops);
  let p = stopsInflight.get(k);
  if (!p) {
    p = (async () => {
      try {
        // With its date, so a train that hasn't started yet is found from the timetable.
        const res = await fetch(api(`trains/${encodeURIComponent(code)}/movements${date ? `?date=${encodeURIComponent(date)}` : ''}`));
        const stops = res.ok ? ((await res.json()) as MovementsResponse).stops : 'none';
        stopsCache.set(k, { at: Date.now(), stops });
        if (stopsCache.size > 100) stopsCache.delete(stopsCache.keys().next().value!);
        return stops;
      } finally {
        stopsInflight.delete(k);
      }
    })();
    stopsInflight.set(k, p);
  }
  return p;
}

/** Photo shown at the top of the panel; files come from `npm run photos` (see describe.ts for which). */
const FOCUS: Record<Stock, string> = { dart: '50% 55%', '29000': '25% 62%', '22000': '50% 55%', mk4: '62% 52%', enterprise: '48% 55%' };

const photoUrl = (kind: Stock) => `${BASE}trains/${kind}.jpg`;

/**
 * Fetch the few train photos in the background once the page is idle, so the
 * first tap on a train shows its photo straight away. Skipped when the visitor
 * has asked their browser to save data.
 */
function preloadPhotos() {
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (conn?.saveData) return;
  for (const kind of Object.keys(FOCUS) as Stock[]) new Image().src = photoUrl(kind);
}
if ('requestIdleCallback' in window) requestIdleCallback(preloadPhotos, { timeout: 4000 });
else setTimeout(preloadPhotos, 2500);


/** "in 3 min", "now", "2 min ago" — minutes are enough here. */
function relative(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const m = Math.round((Date.parse(iso) - now) / 60000);
  if (m === 0) return 'now';
  return m > 0 ? `in ${m} min` : `${-m} min ago`;
}

/**
 * A train that should have left by now but hasn't been reported leaving: how
 * many minutes late it is (against the timetable), or 0 if it isn't overdue.
 * A minute's grace, so "leaving now" isn't instantly called a delay.
 */
function minsOverdue(dep: string | null | undefined, sched: string | null | undefined, now = Date.now()): number {
  if (!dep || now - Date.parse(dep) < 90_000) return 0;
  return Math.max(1, Math.round((now - Date.parse(sched ?? dep)) / 60_000));
}

function lateLabel(mins: number | null): string {
  if (mins == null) return '';
  if (mins <= 1 && mins >= -1) return 'On time';
  return mins > 0 ? `${mins} min late` : `${-mins} min early`;
}

export function createPanel(d: PanelDeps) {
  let code: string | null = null;
  let stops: Stops = 'loading';
  let stopsTimer: number | undefined;
  // Choosing the stop for an alarm (the stops ahead become tappable).
  let picking = false;
  let busy = false;

  d.root.innerHTML = `
    <button class="close" aria-label="Close">${CLOSE_ICON}</button>
    <figure class="t-photo" hidden><img alt="" /></figure>
    <header class="t-head"></header>
    <section class="t-now" aria-live="off"></section>
    <section class="t-stops"></section>`;
  const sheet = attachSheet(d.root, () => close());
  const photo = d.root.querySelector<HTMLElement>('.t-photo')!;
  const photoImg = photo.querySelector('img')!;
  let photoShown: Stock | null = null;
  // The photo's space is kept from the start (so nothing jumps when it arrives)
  // and the picture fades in; a missing photo folds the space away.
  photoImg.onerror = () => { photo.hidden = true; };
  photoImg.onload = () => { photo.classList.remove('loading'); };
  const head = d.root.querySelector<HTMLElement>('.t-head')!;
  const now = d.root.querySelector<HTMLElement>('.t-now')!;
  const list = d.root.querySelector<HTMLElement>('.t-stops')!;
  d.root.querySelector<HTMLButtonElement>('.close')!.onclick = () => close();
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && code) { if (picking) { picking = false; renderStops(); } else close(); } });

  // ── Alarms ──
  // The "Alert me" button lives in the header (renderHead), under the train's name.
  const current = () => { const t = code ? d.getTrain(code) : undefined; return t ? { t, a: alarmFor(t.code, t.date) } : null; };
  function showBell() { if (code && d.getTrain(code)) renderHead(); }
  // Removed from the map's banner, or finished: redraw straight away.
  onAlarmsChange(() => { if (code && d.getTrain(code) && !busy) { renderHead(); renderStops(); } });
  head.addEventListener('click', (e) => {
    const t = e.target as Element;
    if (t.closest('[data-alarm-btn]')) toggleAlarm();
    else if (t.closest('[data-share-btn]')) void shareCurrent(`jake.ie/trains: ${head.querySelector('h3')?.textContent?.trim() ?? ''}`);
  });
  function toggleAlarm() {
    if (!Array.isArray(stops)) { toast(stops === 'loading' ? 'Loading stops…' : "Alerts aren't available for this train."); return; }
    picking = !picking;
    renderHead();
    renderStops();
    // On a phone the stops are below the half-open panel: open it fully to show them.
    if (picking) { sheet.expand(true); list.querySelector('.s-pick')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
  };
  list.addEventListener('click', (e) => {
    const target = e.target as Element;
    const act = target.closest<HTMLElement>('[data-alarm-act]')?.dataset.alarmAct;
    if (act === 'done') { picking = false; renderHead(); renderStops(); return; }
    if (act === 'remove') { void removeAlarm(); return; }
    if (act === 'change') { picking = true; renderHead(); renderStops(); return; }
    const stopId = target.closest<HTMLElement>('[data-alarm-stop]')?.dataset.alarmStop;
    if (picking && stopId) void chooseStop(stopId);
  });
  list.addEventListener('change', (e) => {
    const sel = (e.target as Element).closest<HTMLSelectElement>('[data-alarm-select]');
    if (sel?.value && sel.value !== current()?.a?.station) void chooseStop(sel.value);
  });
  list.addEventListener('keydown', (e) => {
    const stopId = (e.target as Element).closest<HTMLElement>('[data-alarm-stop]')?.dataset.alarmStop;
    if (picking && stopId && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); void chooseStop(stopId); }
  });
  async function chooseStop(stopId: string) {
    const c = current();
    if (!c || busy) return;
    busy = true;
    list.classList.add('busy');
    try {
      const stopName = Array.isArray(stops) ? stops.find((s) => s.nodeId === stopId)?.name : undefined;
      // When it's due to start, so an alert set before it leaves isn't dropped as "missing".
      const starts = Array.isArray(stops) ? Date.parse(stops[0]?.scheduledDeparture ?? '') : NaN;
      const set = await setAlarm(c.t.code, c.t.date, stopId, shortName(stopName ?? stopId), Number.isFinite(starts) ? starts : undefined);
      picking = false;
      if (set.local) {
        // No background push here: say so plainly, with the one fix if there is one.
        toast(`🔔 Alert set: ${set.stationName} · keep this page open${set.tip ? `. ${set.tip}` : ''}`);
        return;
      }
      toast(`🔔 Alert set: ${set.stationName}`);
    } catch (err) {
      toast(err instanceof AlarmError && err.message ? err.message : "Couldn't set the alert. Try again.");
    } finally {
      busy = false;
      list.classList.remove('busy');
      showBell();
      renderStops();
    }
  }
  async function removeAlarm() {
    const c = current();
    if (!c?.a) return;
    const name = c.a.stationName;
    await clearAlarm(c.t.code, c.t.date);
    picking = false;
    toast(`Alert removed: ${name}`);
    showBell();
    renderStops();
  }

  /** maxAgeMs: on opening, a copy fetched moments ago (by prefetch) will do; the 30 s refresh always fetches. */
  async function loadStops(maxAgeMs = 0) {
    if (!code) return;
    const want = code;
    try {
      const got = await fetchStops(want, d.getTrain(want)?.date, maxAgeMs);
      if (want !== code) return;
      stops = got;
      if (Array.isArray(stops)) d.onStops?.(want, stops);
    } catch {
      if (want === code && stops === 'loading') stops = 'none';
    }
    renderNow();
    renderStops();
  }

  function open(c: string) {
    if (code !== c) {
      // Opened before: show the stops from last time straight away; they refresh just after.
      stops = stopsCache.get(stopsKey(c, d.getTrain(c)?.date))?.stops ?? 'loading';
      picking = false;
    }
    code = c;
    sheet.show();
    clearInterval(stopsTimer);
    stopsTimer = window.setInterval(() => void loadStops(), 30_000);
    void loadStops(10_000);
    refresh();
    d.onChange(code);
  }

  function close() {
    code = null;
    picking = false;
    sheet.hide();
    clearInterval(stopsTimer);
    d.onChange(null);
  }

  /** Re-render from the latest snapshot (called after each poll). */
  function refresh() {
    if (!code) return;
    if (!d.getTrain(code)) { close(); return; }
    showBell();
    renderHead();
    renderNow();
    renderStops();
  }

  const stopFor = (nodeId: string | undefined) =>
    Array.isArray(stops) && nodeId ? stops.find((s) => s.nodeId === nodeId && s.kind !== 'timing') : undefined;

  function renderPhoto(t: Train) {
    const kind = stockFor(t);
    if (kind === photoShown) return;
    photoShown = kind;
    photoImg.alt = `${STOCK_NAME[kind]} train`;
    photo.hidden = false;
    photo.classList.add('loading');
    photoImg.style.objectPosition = FOCUS[kind];
    photoImg.src = photoUrl(kind);
  }

  /** "Alert me", or once set "Alert: Dun Laoghaire" (tap to change). */
  function alertButton(t: Train): string {
    const a = alarmFor(t.code, t.date);
    return `<button class="t-alert${a ? ' on' : ''}" type="button" data-alarm-btn aria-pressed="${a ? 'true' : 'false'}"${picking ? ' aria-expanded="true"' : ''}>`
      + `${BELL_ICON}<span>${a ? `Alert: <b>${esc(a.stationName)}</b>` : 'Alert me'}</span></button>`;
  }

  function renderHead() {
    const t = d.getTrain(code!)!;
    renderPhoto(t);
    const line = d.lineFor(t.code);
    const late = lateLabel(t.lateMins);
    const issue = shownIssues(t.issues)[0];
    head.style.setProperty('--c', line?.colour ?? 'var(--ink)');
    head.innerHTML = `
      <h3 class="t-dest"><span class="t-to">To</span> ${esc(shortName(t.destination ?? '?'))}</h3>
      <div class="t-meta">
        <p class="t-sub"><span class="swatch" aria-hidden="true"></span>${esc(trainKind(t))} from ${esc(shortName(t.origin ?? '?'))}</p>
        ${late ? `<span class="t-late ${lateClass(t.lateMins)}">${late}</span>` : ''}
      </div>
      <div class="t-actions">${alertButton(t)}<button class="t-share" type="button" data-share-btn aria-label="Share this train">${SHARE_ICON}<span>Share</span></button></div>
      ${issue ? `<p class="t-issue" title="${esc(shownIssues(t.issues).map((i) => i.message).join('\n\n'))}">${issue.kind === 'stale' ? 'No recent update, so its position may be out of date.' : issue.kind === 'lost' ? esc(issue.message) : 'Irish Rail\'s data for this train looks wrong.'}</p>` : ''}`;
  }

  /** What happens next, and when: the panel's headline number. */
  function renderNow() {
    if (!code) return;
    const t = d.getTrain(code);
    if (!t) return;
    const a = t.activity;
    const pos = t.position;
    let label = '';
    let place = '';
    let side = '';
    let sideLate = false;
    if (a.kind === 'departed' || a.kind === 'passed') {
      const next = stopFor(pos?.toId);
      const due = t.timing?.nextExpectedArrival ?? next?.expectedArrival ?? t.timing?.nextScheduledArrival ?? next?.scheduledArrival;
      const toFinal = !!t.destination && shortName(a.next) === shortName(t.destination);
      place = shortName(a.next);
      if (toFinal && due && Date.now() - Date.parse(due) > 60_000) {
        // Terminus arrivals are often reported late: don't leave it "due now" for ages.
        label = 'Arriving at';
        side = `due ${clock(due)}`;
      } else {
        label = 'Next stop';
        side = due ? (Date.parse(due) < Date.now() ? 'due now' : relative(due)) : '';
      }
    } else if (a.kind === 'arrived') {
      const here = stopFor(pos?.fromId);
      const dep = t.timing?.expectedDeparture ?? here?.expectedDeparture ?? here?.scheduledDeparture;
      label = 'Now at';
      place = shortName(a.at);
      side = dep && Date.parse(dep) > Date.now() ? `leaves ${relative(dep)}` : 'leaving now';
    } else if (a.kind === 'expected') {
      // Not on the map yet (opened from a station's timetable): its first stop's times.
      const first = !pos && Array.isArray(stops) ? stops[0] : undefined;
      const dep = t.timing?.expectedDeparture ?? t.timing?.scheduledDeparture ?? stopFor(pos?.fromId)?.scheduledDeparture
        ?? first?.expectedDeparture ?? first?.scheduledDeparture;
      const sched = t.timing?.scheduledDeparture ?? stopFor(pos?.fromId)?.scheduledDeparture ?? first?.scheduledDeparture ?? dep;
      const at = a.departureTime || (sched ? clock(sched) : '');
      place = shortName(a.at || first?.name || '');
      const late = minsOverdue(dep, sched);
      if (late) {
        // Should have started by now, and Irish Rail hasn't reported it leaving.
        label = `Due to leave at ${at} from`;
        side = `${late} min late`;
        sideLate = true;
      } else {
        label = `Leaves at ${at} from`;
        side = dep ? relative(dep) : '';
      }
    } else if (a.kind === 'terminated') {
      label = 'Arrived at';
      place = shortName(a.at);
    }
    now.innerHTML = place
      ? `<p class="t-now-label">${esc(label)}</p><p class="t-now-row"><span class="t-now-place">${esc(place)}</span><span class="t-when${sideLate ? ' late' : ''}">${esc(side)}</span></p>`
      : '';
  }

  /**
   * The line ahead, drawn like the map: the line in its colour, each stop with
   * the map's station marker, the stop it last left greyed above, and the
   * train's own arrow on the line between them (or the station lit up yellow
   * while it's stopped there).
   */
  function renderStops() {
    if (!code) return;
    // Don't redraw under an open dropdown (it would close).
    if (picking && document.activeElement?.matches('[data-alarm-select]')) return;
    const t = d.getTrain(code);
    if (!t) { list.innerHTML = ''; return; }
    const colour = d.lineFor(code)?.colour ?? 'var(--ink)';
    list.style.setProperty('--c', colour);
    const event = lastEvent(d.net, t, Date.now(), Array.isArray(stops) ? stops.filter((s) => s.kind !== 'timing').map((s) => s.name) : undefined);
    if (!Array.isArray(stops)) {
      // No timetable (yet): for a moving train, at least say what it last did.
      const moving = t.activity.kind === 'departed' || t.activity.kind === 'passed';
      list.innerHTML = moving && event ? `<p class="t-event-only">${esc(event)}</p>` : '';
      return;
    }
    const calls = stops.filter((s) => s.kind !== 'timing');
    const a = t.activity;
    const pos = t.position;
    const moving = a.kind === 'departed' || a.kind === 'passed';
    const idx = (id: string | undefined) => (id ? calls.findIndex((s) => s.nodeId === id) : -1);
    // Done: everything before the stop it's heading for (or standing at). That
    // covers a train only reported passing somewhere it doesn't call (Hazelhatch
    // on a Galway train) when Irish Rail never recorded it leaving its last stop.
    // By timetable order, so it also works when it's heading for a place it only
    // passes (Portlaoise, where a Tralee train leaves the map).
    const target = pos ? stops.find((s) => s.nodeId === (pos.moving ? pos.toId : pos.fromId)) : undefined;
    const doneBefore = target ? calls.filter((s) => s.order < target.order).length - 1 : -1;
    const lastDone = Math.max(
      pos?.moving ? idx(pos.fromId) : -1,
      doneBefore,
      calls.reduce((acc, s, i) => (s.actualDeparture ? i : acc), -1),
    );
    const behind = lastDone >= 0 ? calls[lastDone] : undefined;
    const ahead = calls.slice(lastDone + 1);
    if (!ahead.length) { list.innerHTML = ''; return; }
    // Stopped in a station (or waiting at its first stop): that station is lit.
    const hereName = a.kind === 'arrived' ? a.at : a.kind === 'expected' ? a.at : null;
    const isHere = (s: StopTime) =>
      !moving && ((pos?.fromId && s.nodeId === pos.fromId) || (hereName != null && shortName(s.name) === shortName(hereName)));

    // Times: when it will actually be there (delay included). If that isn't the
    // timetabled time, the timetabled one is shown crossed out beside it, as on
    // a station departure board, so there's no doubt which is which.
    let anyChanged = false;
    const onTime = t.lateMins != null && t.lateMins <= 1;
    const timeCell = (shown: string | null, sched: string | null) => {
      if (!shown) return '';
      const now = clock(shown);
      const was = sched ? clock(sched) : null;
      if (!was || was === now) return `<span class="s-exp">${now}</span>`;
      // Only a real delay changes the time shown, by the same rule as the badge
      // up top ("On time" up to 1 min late). On time or early: the timetable's time.
      const lateBy = (Date.parse(shown) - Date.parse(sched!)) / 60_000;
      if (onTime || lateBy < 2) return `<span class="s-exp">${was}</span>`;
      anyChanged = true;
      return `<s class="s-sched" aria-label="timetabled ${was}">${was}</s>`
        + `<span class="s-exp late" aria-label="now ${now}">${now}</span>`;
    };
    // The alarm's stop, if it's still ahead (once the train has gone past, forget it).
    let alarm = alarmFor(t.code, t.date);
    const aheadIds = new Set(ahead.filter((s) => !isHere(s)).map((s) => s.nodeId));
    // Standing at the alert's station keeps it (it still says when it leaves), except
    // at the end of the line: arriving there is the end of the alert.
    const atAlarm = alarm && ahead.some((s) => isHere(s) && s.nodeId === alarm!.station && s.kind !== 'destination');
    const reachedEnd = alarm && t.activity.kind === 'terminated';
    if (alarm && ((!aheadIds.has(alarm.station) && !atAlarm) || reachedEnd)) { forgetAlarm(t.code, t.date); alarm = null; showBell(); }
    // Stops you can set an alarm for: on the map, still to come, not where it's standing, not its first stop.
    const canAlarm = (s: StopTime) => !!s.nodeId && s.kind !== 'origin' && !isHere(s);
    const row = (s: StopTime, cls: string, shown: string | null, sched: string | null) => {
      const pill = !!s.nodeId && !!d.isPill?.(s.nodeId); // same marker as the map
      const lit = cls.includes('here');
      const isAlarm = !!alarm && s.nodeId === alarm.station && !cls.includes('behind');
      const pick = picking && !cls.includes('behind') && canAlarm(s);
      const attrs = pick ? ` data-alarm-stop="${esc(s.nodeId!)}" role="button" tabindex="0" aria-label="Alert for ${esc(shortName(s.name))}"` : '';
      return `<li class="s-row ${cls}${isAlarm ? ' alarmed' : ''}${pick ? ' pickable' : ''}"${attrs}><span class="s-rail">${stationIcon({ pill, lit })}</span>`
        + `<span class="s-name">${esc(shortName(s.name))}${isAlarm ? `<span class="s-bell" aria-label="alarm set">${BELL_ICON}</span>` : ''}</span>`
        + `<span class="s-time">${timeCell(shown, sched)}</span></li>`;
    };
    const parts: string[] = [];
    if (behind) parts.push(row(behind, 'behind', behind.actualDeparture ?? behind.expectedDeparture ?? behind.scheduledDeparture, behind.scheduledDeparture));
    if (moving) parts.push(`<li class="s-train"><span class="s-rail">${trainIcon(90)}</span><span class="s-event">${esc(event)}</span></li>`);
    ahead.forEach((s, i) => {
      const sched = s.kind === 'origin' ? s.scheduledDeparture : s.scheduledArrival ?? s.scheduledDeparture;
      const exp = s.kind === 'origin' ? s.expectedDeparture : s.expectedArrival ?? s.expectedDeparture;
      const cls = [isHere(s) ? 'here' : i === 0 && moving ? 'next' : '', s.kind === 'destination' ? 'end' : ''].join(' ').trim();
      parts.push(row(s, cls, s.actualArrival ?? exp ?? sched, sched));
    });
    // Say plainly what the times are, so "5 min late" up top and the times below never disagree.
    // (Crossed-out times speak for themselves, so they get no note.)
    const note = anyChanged
      ? ''
      : t.lateMins && t.lateMins > 1
        ? `Timetabled times. Irish Rail hasn't updated them for the ${t.lateMins} min delay yet.`
        : '';
    // Choosing: a dropdown of the stops still to come (or tap one in the list).
    const choices = ahead.filter(canAlarm);
    const pickBar = picking
      ? `<div class="s-pick">
          <label class="s-pick-field"><span>${BELL_ICON}<span class="vh">Alert for</span></span>
            <select data-alarm-select aria-label="Alert for which stop">
              ${alarm ? '' : '<option value="" selected disabled>Choose a stop…</option>'}
              ${choices.map((s) => `<option value="${esc(s.nodeId!)}"${alarm?.station === s.nodeId ? ' selected' : ''}>${esc(shortName(s.name))}</option>`).join('')}
            </select></label>
          <div class="s-pick-btns">${alarm ? '<button data-alarm-act="remove">Remove</button>' : ''}<button data-alarm-act="done">${alarm ? 'Done' : 'Cancel'}</button></div>
          <p class="s-pick-hint">Or tap a stop below.</p></div>`
      : '';
    // Set: say so at the top, with when it's due there.
    const alarmStop = alarm ? ahead.find((s) => s.nodeId === alarm!.station) : undefined;
    const alarmDue = alarmStop ? alarmStop.expectedArrival ?? alarmStop.scheduledArrival ?? alarmStop.expectedDeparture ?? alarmStop.scheduledDeparture : null;
    const alarmBar = !picking && alarm
      ? `<div class="s-alarm"><span class="s-alarm-icon">${BELL_ICON}</span>
          <p>Alert for <b>${esc(alarm.stationName)}</b>${alarmDue ? `<span class="s-alarm-when">due ${clock(alarmDue)}</span>` : ''}</p>
          <button data-alarm-act="change">Change</button>
          <button class="s-alarm-x" data-alarm-act="remove" aria-label="Remove alert">✕</button></div>`
      : '';
    list.classList.toggle('picking', picking);
    list.innerHTML = `${pickBar}${alarmBar}${note ? `<p class="s-note">${esc(note)}</p>` : ''}<ol class="strip">${parts.join('')}</ol>`;
  }

  // Keep "in 3 min" and "Left X 2 min ago" fresh between polls.
  setInterval(() => { renderNow(); renderStops(); }, 15_000);

  /** Start fetching a train's stops before it's opened: called as a finger touches it (or a mouse is over it). */
  function prefetch(c: string) {
    void fetchStops(c, d.getTrain(c)?.date, 10_000).catch(() => {});
  }

  return { open, close, refresh, prefetch, get selected() { return code; } };
}
