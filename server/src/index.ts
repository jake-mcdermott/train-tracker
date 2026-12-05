import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import { ALERTS, network } from '@tt/shared';
import type { ConnectionOption, JourneyOption, JourneyResponse, MovementsResponse, ServiceUpdatesResponse, StationTimetable, Train, TrainsResponse } from '@tt/shared';
import { headsTowards, journeyFrom } from './journey.ts';
import { buildGraph } from '@tt/shared';
import { BoardCache, fixtureBoardXml } from './board.ts';
import { fetchAllStations, fetchCurrentTrains, fetchStationBoardXml, fetchTrainMovementsXml, parseCurrentTrainsXml, type RawTrainPosition } from './irishRail.ts';
import { applyCallingPattern, judgeStale, MovementsCache, parseMovementsXml, rejectImpossiblePosition, retireLostTrain, timingFor } from './movements.ts';
import type { Recorder } from './recorder.ts';
import { TrainTrace } from './trace.ts';
import { FeedGapHold } from './hold.ts';
import { hiddenReason, normaliseTrains, StateTracker, stations } from './trains.ts';
import { PlaceBook } from './places.ts';
import { endOfServiceDay, GTFS_URL, Timetable } from './timetable.ts';
import { generateVapidKeys, Pusher, validSubscription } from './push.ts';
import { Alarms } from './alarms.ts';
import { ServiceUpdates, type UpdateStore } from './serviceUpdates.ts';

const PORT = Number(process.env.PORT ?? 3100); // not 3000: that's jake.ie's Next.js dev server
const HOST = process.env.HOST ?? '127.0.0.1';
const POLL_MS = Number(process.env.TT_POLL_MS ?? 10_000);
const USE_FIXTURE = process.env.TT_FIXTURE === '1';
/** Everything is served under this prefix (the site lives at jake.ie/trains). */
const BASE = '/trains';

/** The sample snapshot was taken at this moment; fixture times are shifted so it looks "live". */
const FIXTURE_CLOCK = Date.parse('2026-10-03T09:42:00+01:00');
const fixtureShift = Date.now() - FIXTURE_CLOCK;

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });

// Standard hardening headers on every response: no MIME sniffing, no framing by
// other sites, no referrer leaks, and no camera/mic/location access.
app.addHook('onRequest', async (_req, reply) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'SAMEORIGIN');
  reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
});
// Compress API answers (the train list is re-fetched every 15 s, and JSON
// shrinks 5-10x). Brotli where the browser takes it, else gzip. The same body
// is sent to every visitor until the next poll, so the last result is reused.
const brotli = promisify(brotliCompress);
const gz = promisify(gzip);
let lastCompressed: { body: string; enc: string; out: Buffer } | null = null;
app.addHook('onSend', async (req, reply, payload) => {
  if (typeof payload !== 'string' || payload.length < 1024) return payload;
  if (!String(reply.getHeader('content-type') ?? '').includes('json')) return payload;
  reply.header('Vary', 'Accept-Encoding');
  const accepts = String(req.headers['accept-encoding'] ?? '');
  const enc = /\bbr\b/.test(accepts) ? 'br' : /\bgzip\b/.test(accepts) ? 'gzip' : null;
  if (!enc) return payload;
  let out: Buffer;
  if (lastCompressed && lastCompressed.enc === enc && lastCompressed.body === payload) out = lastCompressed.out;
  else {
    out = enc === 'br'
      ? await brotli(payload, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } })
      : await gz(payload, { level: 6 });
    lastCompressed = { body: payload, enc, out };
  }
  reply.header('Content-Encoding', enc);
  reply.removeHeader('content-length');
  return out;
});

/** Bumped whenever the snapshot changes (new poll or timings filled in); the trains endpoint's ETag. */
let version = 0;
const startedAt = new Date().toISOString();
const tracker = new StateTracker();
// Place names Irish Rail uses that aren't on the map (junctions, timing points):
// logged once each, so they can be added if worth showing.
tracker.onUnknownPlace = (name) => app.log.warn({ place: name }, 'Irish Rail reported a place that is not on the map');
const movements = new MovementsCache(
  USE_FIXTURE
    ? async (code) => {
        const f = new URL(`../fixtures/movements/${code.replace(/\W/g, '')}.xml`, import.meta.url);
        return existsSync(f) ? readFile(f, 'utf8') : null;
      }
    : fetchTrainMovementsXml,
  stations,
  () => (USE_FIXTURE ? fixtureShift : 0),
);
// Junctions and timing points (Killucan, North Strand Junction…), learned from
// timetables and the live feed; used to place trains between stations.
const places = new PlaceBook();
movements.onStops = (stops) => places.learnFromTimetable(stops);
tracker.onPlaceReport = (name) => places.noteFeed(name);

/**
 * Station boards. In fixture mode there's no station feed, so build one from
 * the sample timetables: every fixture train that hasn't yet left the station.
 */
const BOARD_MINS = 90;
const boards = new BoardCache(
  USE_FIXTURE
    ? (code) => fixtureBoardXml(new URL('../fixtures/movements/', import.meta.url), code)
    : (code) => fetchStationBoardXml(code, BOARD_MINS),
  BOARD_MINS,
  () => (USE_FIXTURE ? fixtureShift : 0),
);

/**
 * The published timetable, for journeys beyond the live board's 90 minutes.
 * Downloaded at start-up and twice a day; TT_GTFS_FILE uses a local copy
 * instead (and is the only source in fixture mode).
 */
const timetable = new Timetable(network);
const TIMETABLE_REFRESH_MS = 12 * 3600_000;
async function loadTimetable() {
  try {
    const file = process.env.TT_GTFS_FILE;
    if (!file && USE_FIXTURE) return;
    const zip = file ? await readFile(file) : await fetchZip(GTFS_URL);
    timetable.load(zip);
    app.log.info({ trips: timetable.size, validUntil: timetable.validUntil }, 'timetable loaded');
    setTimeout(loadTimetable, TIMETABLE_REFRESH_MS).unref();
  } catch (err) {
    app.log.warn({ err: (err as Error).message }, 'timetable download failed; retrying in 30 minutes');
    setTimeout(loadTimetable, 30 * 60_000).unref();
  }
}
async function fetchZip(url: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`timetable: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
void loadTimetable();

/**
 * Irish Rail's own station codes. The map's station ids are Irish Rail codes,
 * but for stations added without one to hand, the real code is learned here
 * (by name, else position) and used for boards and timetables.
 */
let stationCodes: { at: string; corrected: Record<string, string>; unmatched: string[] } | null = null;
async function learnStationCodes() {
  if (USE_FIXTURE) return;
  try {
    const r = stations.learnCodes(await fetchAllStations());
    stationCodes = { at: new Date().toISOString(), ...r };
    if (Object.keys(r.corrected).length || r.unmatched.length) app.log.warn(r, 'map station ids that are not Irish Rail codes');
  } catch (err) {
    app.log.warn({ err: (err as Error).message }, 'station list unavailable; retrying in 10 minutes');
    setTimeout(learnStationCodes, 10 * 60_000).unref();
  }
}
void learnStationCodes();

/**
 * Train alarms (push notifications). The VAPID keys identify this server to
 * browsers' push services; set them once with `fly secrets set` (make a pair
 * with `npx tsx server/src/vapid-keys.ts`). Without them a fresh pair is made
 * at each start, which works but makes every phone re-subscribe after a deploy.
 */
const vapid = process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY
  ? { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY }
  : generateVapidKeys();
if (!process.env.VAPID_PUBLIC_KEY) app.log.warn('VAPID keys not set; using a temporary pair (see server/src/vapid-keys.ts)');
const pusher = new Pusher(vapid, 'https://jake.ie/trains');
/**
 * A train's stops: Irish Rail's own list (every stop, with live times), else the
 * published timetable's (map stops, scheduled times), e.g. for a train that
 * hasn't started yet and that Irish Rail has no list for yet.
 */
async function stopsFor(code: string, date: string, maxAgeMs: number) {
  const live = await movements.get(code, date, maxAgeMs).catch(() => null);
  return live?.length ? live : timetable.stopsFor(code, date);
}
/** Trains this server will look up: running now, or timetabled to run that day. */
const knownTrain = (code: string, date: string) =>
  latest.trains.some((t) => t.code === code && t.date === date) || timetable.knows(code, date);


// The arrival recorder: every finished train's stop-by-stop times, to SQLite.
// TT_DB sets the file (a Fly volume in production: /data/trains.db); off in
// fixture mode unless TT_DB is given. If the file can't be opened, or this Node
// has no built-in SQLite (it needs 22.5+), the map still runs, just without recording.
const DB_PATH = process.env.TT_DB ?? (USE_FIXTURE ? null : process.env.NODE_ENV === 'production' ? '/data/trains.db' : 'data/trains.db');

// Alarms are saved to the same database, so a deploy or restart doesn't drop them.
let alarmStore: import('./alarmStore.ts').AlarmStore | undefined;
if (DB_PATH) {
  try {
    const { SqliteAlarmStore } = await import('./alarmStore.ts');
    alarmStore = new SqliteAlarmStore(DB_PATH);
  } catch (err) {
    app.log.warn({ err, path: DB_PATH }, 'alarms: not saved between restarts (database could not be opened)');
  }
}
const alarms = new Alarms(
  (sub, msg, topic) => pusher.send(sub, msg, topic),
  (code, date) => stopsFor(code, date, 60_000),
  (code, date) => latest.trains.find((t) => t.code === code && t.date === date),
  alarmStore,
);
// Irish Rail's service updates: its posts on X (with X_BEARER_TOKEN set; see
// serviceUpdates.ts) and irishrail.ie's notices, for the map's feed. Kept in
// the same database, so a restart neither loses them nor reads posts twice.
let updateStore: UpdateStore | undefined;
if (DB_PATH) {
  try {
    const { SqliteUpdateStore } = await import('./updateStore.ts');
    updateStore = new SqliteUpdateStore(DB_PATH);
  } catch (err) {
    app.log.warn({ err, path: DB_PATH }, 'service updates: not saved between restarts (database could not be opened)');
  }
}
const serviceUpdates = new ServiceUpdates({ net: network, bearer: process.env.X_BEARER_TOKEN || undefined, store: updateStore, log: app.log });
if (!serviceUpdates.xEnabled) app.log.info('service updates: X_BEARER_TOKEN not set, so Irish Rail\'s X posts are off (irishrail.ie notices only)');

// Alerts are off for now (shared/src/features.ts): none are kept or checked, and new ones are refused.
if (!ALERTS) alarms.clear();
else if (alarms.size) app.log.info({ alarms: alarms.size }, 'alarms: carried on from before the restart');
let recorder: Recorder | null = null;
if (DB_PATH) {
  try {
    const { Recorder } = await import('./recorder.ts');
    recorder = new Recorder(DB_PATH, {
      fetchStops: async (code, trainDate) => {
        const xml = await fetchTrainMovementsXml(code, trainDate);
        return xml ? parseMovementsXml(xml, stations) : null;
      },
      log: app.log,
    });
    const rechecking = recorder.recheckVanished();
    app.log.info({ path: DB_PATH, rechecking }, 'recorder: recording finished trains');
  } catch (err) {
    app.log.warn({ err, path: DB_PATH }, 'recorder: off (database could not be opened)');
  }
}

// What the server made of each train over the last 2 hours (/trains/api/trace/:code).
const trace = new TrainTrace();
// Running trains that briefly drop out of Irish Rail's feed stay on the map for up to 3 min.
const hold = new FeedGapHold();

let latest: TrainsResponse = { fetchedAt: new Date(0).toISOString(), source: USE_FIXTURE ? 'fixture' : 'live', trains: [] };
let lastError: string | null = null;

async function loadRaw(): Promise<RawTrainPosition[]> {
  if (USE_FIXTURE) {
    const xml = await readFile(new URL('../fixtures/currentTrains.xml', import.meta.url), 'utf8');
    return parseCurrentTrainsXml(xml);
  }
  return fetchCurrentTrains();
}

function attachTimings(trains: Train[], nowMs: number) {
  for (const t of trains) {
    const hit = movements.peek(t.code, t.date);
    if (hit && rejectImpossiblePosition(t, hit.stops, nowMs)) { t.timing = null; continue; }
    if (retireLostTrain(t, hit?.stops ?? null, nowMs)) { t.timing = null; continue; }
    if (hit) judgeStale(t, hit.stops, nowMs);
    if (hit) applyCallingPattern(t, hit.stops);
    t.timing = hit ? timingFor(t, hit.stops, tracker.passedOf(`${t.date}|${t.code}`), (n) => places.locate(n)) : null;
  }
}

/** A train's movements are worth (re)fetching when it has just left a station or we have none. */
function needsMovements(t: Train): boolean {
  if (!t.position || t.status === 'T') return false;
  const hit = movements.peek(t.code, t.date);
  if (!hit) return true;
  if (t.position.moving && Date.parse(t.position.since) > hit.at) return true;
  return Date.now() - hit.at > 5 * 60_000;
}

/**
 * One poller for everyone: the upstream API is polled on a fixed interval
 * regardless of how many browsers are open, and every client gets the same
 * snapshot. Finished trains are handed to the recorder from here.
 */
async function poll() {
  try {
    const raw = await loadRaw();
    const now = new Date().toISOString();
    const inFeed = normaliseTrains(raw, tracker, now, Date.parse(now) - (USE_FIXTURE ? fixtureShift : 0));
    // The recorder sees only what's really in the feed (it has its own 20-minute "vanished" rule).
    const { trains, held } = hold.apply(inFeed, Date.parse(now));
    attachTimings(trains, Date.now()); // timetable times are already shifted to look live in fixture mode
    trace.record(trains, Date.now(), 'poll', held);
    latest = { fetchedAt: now, source: USE_FIXTURE ? 'fixture' : 'live', trains };
    if (recorder) {
      recorder.observe(inFeed, Date.now());
      void recorder.drain().catch((err) => app.log.warn({ err }, 'recorder: drain failed'));
    }
    version++;
    lastError = null;

    movements.retain(new Set(trains.map((t) => `${t.date}|${t.code}`)));
    if (ALERTS) void alarms.tick().catch((err) => app.log.warn({ err }, 'alarm check failed'));
    const due = trains.filter(needsMovements);
    if (due.length) {
      // Don't hold the snapshot back; fill in timings as movements arrive.
      void movements.refresh(due).then(() => { attachTimings(latest.trains, Date.now()); trace.record(latest.trains, Date.now(), 'movements', held); version++; }).catch((err) => app.log.warn({ err }, 'movements refresh failed'));
    }
  } catch (err) {
    lastError = (err as Error).message;
    app.log.warn({ err }, 'poll failed');
  }
}

// Every train in Irish Rail's feed that isn't on the map right now, and why
// ("Off the map", "Not leaving until 07:05", "a different train tracked under
// its code"…), for checking a train someone expected to see.
app.get(`${BASE}/api/hidden`, async (_req, reply) => {
  reply.header('Cache-Control', 'no-cache');
  const hidden = latest.trains
    .map((t) => ({ code: t.code, status: t.status, said: t.publicMessage.replace(/\\n/g, ' / '), why: hiddenReason(t) }))
    .filter((x) => x.why)
    .sort((x, y) => x.code.localeCompare(y.code));
  return { fetchedAt: latest.fetchedAt, onMap: latest.trains.length - hidden.length, hidden };
});

// Every off-map place seen so far: name, codes, where it sits between map
// stations, and how often timetables and the live feed mention it.
app.get(`${BASE}/api/places`, async (_req, reply) => {
  reply.header('Cache-Control', 'no-cache');
  return { since: startedAt, places: places.list() };
});

// Diagnostics: every change in what the server made of one train over the last
// 2 hours (Irish Rail's message, the parsed activity, the map position or none,
// warnings, timing). For "why did this train vanish / jump?".
app.get(`${BASE}/api/trace/:code`, async (req, reply) => {
  reply.header('Cache-Control', 'no-cache');
  const code = String((req.params as { code: string }).code).slice(0, 12);
  const entries = trace.get(code);
  return entries.length ? { code: code.toUpperCase(), entries } : { code: code.toUpperCase(), entries, known: trace.codes() };
});

// Early punctuality stats from the recorder: overall, by service, worst routes and
// the latest trains saved. ?days=N (1-365, default 60). Cached for 5 minutes: it's a
// few seconds' work over every stop (jake.ie/punctuality asks every 15 minutes).
let statsCache: { key: number; at: number; body: unknown } | null = null;
app.get(`${BASE}/api/stats`, async (req, reply) => {
  if (!recorder) return reply.code(503).send({ error: 'The recorder is off.' });
  const q = Number((req.query as { days?: string }).days ?? 60);
  const days = Number.isFinite(q) ? Math.min(365, Math.max(1, Math.round(q))) : 60;
  reply.header('Cache-Control', 'no-cache');
  if (!statsCache || statsCache.key !== days || Date.now() - statsCache.at > 5 * 60_000) {
    statsCache = { key: days, at: Date.now(), body: recorder.summary(days) };
  }
  return statsCache.body;
});

// Irish Rail's latest service updates, newest first.
app.get(`${BASE}/api/updates`, async (_req, reply) => {
  reply.header('Cache-Control', 'no-cache');
  const body: ServiceUpdatesResponse = { fetchedAt: new Date().toISOString(), x: serviceUpdates.xEnabled, updates: serviceUpdates.list() };
  return body;
});

/** The disruption history: every notice from the last `days` (1–365, default 90) days. */
app.get(`${BASE}/api/updates/history`, async (req, reply) => {
  const days = Math.min(365, Math.max(1, Number((req.query as { days?: string }).days) || 90));
  reply.header('Cache-Control', 'public, max-age=300');
  return { fetchedAt: new Date().toISOString(), days, updates: serviceUpdates.history(days) };
});

app.get(`${BASE}/api/health`, async () => ({
  ok: lastError === null, lastError, fetchedAt: latest.fetchedAt, source: latest.source,
  alarms: alarms.size,
  updates: { x: serviceUpdates.xEnabled, shown: serviceUpdates.list().length, lastError: serviceUpdates.lastError },
  stationCodes,
  recorder: recorder ? recorder.status() : null,
  timetable: { trips: timetable.size, loadedAt: timetable.loadedAt && new Date(timetable.loadedAt).toISOString(), validUntil: timetable.validUntil },
}));

app.get(`${BASE}/api/network`, async (_req, reply) => {
  reply.header('Cache-Control', 'public, max-age=300');
  return network;
});

// Browsers check every few seconds; most checks find nothing new, so each
// snapshot gets a version tag and an unchanged one is answered with an empty 304.
app.get(`${BASE}/api/trains`, async (req, reply) => {
  const tag = `"v${version}"`;
  reply.header('Cache-Control', 'no-cache');
  reply.header('ETag', tag);
  if (req.headers['if-none-match'] === tag) return reply.code(304).send();
  return latest;
});

app.get<{ Params: { code: string }; Querystring: { date?: string } }>(`${BASE}/api/trains/:code/movements`, async (req, reply) => {
  const code = req.params.code.toUpperCase();
  // Only trains running now, or timetabled for the day asked about (?date=01 Nov 2026,
  // for a train that hasn't started yet): the URL can't make this server fetch
  // arbitrary trains or dates from Irish Rail.
  const date = req.query.date ?? latest.trains.find((t) => t.code === code)?.date;
  if (!date || !knownTrain(code, date)) return reply.code(404).send({ error: 'unknown train' });
  const stops = await stopsFor(code, date, 20_000);
  if (!stops?.length) return reply.code(404).send({ error: 'no movements available' });
  const hit = movements.peek(code, date);
  reply.header('Cache-Control', 'no-store');
  const body: MovementsResponse = { code, date, fetchedAt: new Date(hit?.at ?? Date.now()).toISOString(), stops };
  return body;
});

// Station boards kept warm, so opening one never waits on Irish Rail: the city-centre
// stations, and any opened in the last 15 minutes. Refreshed one at a time every 30 s
// (well inside the boards' one-minute "answer now, refresh behind" window), which is a
// few requests a minute to Irish Rail.
const WARM_STATIONS = ['CNLLY', 'TARA', 'PERSE', 'GCDK', 'HSTON', 'DLERY'];
const WARM_RECENT_MS = 15 * 60_000;
const WARM_MAX = 12;
const WARM_EVERY_MS = 30_000;
/** Station id → when its board was last opened (most recent last). */
const recentBoards = new Map<string, number>();
function noteBoardOpened(id: string) {
  recentBoards.delete(id);
  recentBoards.set(id, Date.now());
}
async function warmBoards() {
  const now = Date.now();
  for (const [id, at] of recentBoards) if (now - at > WARM_RECENT_MS) recentBoards.delete(id);
  const ids = [...new Set([...WARM_STATIONS, ...[...recentBoards.keys()].reverse()])].slice(0, WARM_MAX);
  for (const id of ids) {
    const st = stations.byCode(id);
    if (st) await boards.get(stations.apiCode(st.id), st.apiName).catch(() => null);
  }
}

app.get<{ Params: { code: string } }>(`${BASE}/api/stations/:code/board`, async (req, reply) => {
  const st = stations.byCode(req.params.code);
  if (!st) return reply.code(404).send({ error: 'unknown station' });
  noteBoardOpened(st.id);
  const board = await boards.get(stations.apiCode(st.id), st.apiName);
  if (!board) return reply.code(502).send({ error: 'station board unavailable' });
  reply.header('Cache-Control', 'no-store');
  return board;
});

// The rest of the day's departures from a station, from the published timetable:
// "Show later trains", past the 90 minutes Irish Rail's live board covers.
// ?after=ISO (default: 90 minutes from now), until the railway's day ends (03:00).
app.get<{ Params: { code: string }; Querystring: { after?: string } }>(`${BASE}/api/stations/:code/timetable`, async (req, reply) => {
  const st = stations.byCode(req.params.code);
  if (!st) return reply.code(404).send({ error: 'unknown station' });
  if (!timetable.size) return reply.code(503).send({ error: 'timetable not loaded yet' });
  const now = Date.now();
  const asked = Date.parse(req.query.after ?? '');
  const from = Number.isFinite(asked) ? Math.min(Math.max(asked, now), now + 24 * 3600_000) : now + 90 * 60_000;
  const until = endOfServiceDay(now);
  reply.header('Cache-Control', 'no-store');
  const body: StationTimetable = {
    code: st.id, from: new Date(from).toISOString(), until: new Date(until).toISOString(),
    departures: from < until ? timetable.departures(st.id, from, until) : [],
  };
  return body;
});

// Next direct trains from one station to another: the first station's board,
// with each train's timetable checked for a later call at the second. Cached
// briefly per pair, since a whole office may ask for the same commute.
const journeys = new Map<string, { at: number; body: JourneyResponse }>();
const railGraph = buildGraph(network);
const JOURNEY_TTL_MS = 20_000;
const MAX_CANDIDATES = 12;
/** How far ahead "Going to…" looks, live board plus timetable. */
const JOURNEY_HOURS = 6;
const MAX_JOURNEYS = 24;
app.get<{ Querystring: { from?: string; to?: string } }>(`${BASE}/api/journey`, async (req, reply) => {
  const from = stations.byCode(req.query.from ?? '');
  const to = stations.byCode(req.query.to ?? '');
  if (!from || !to || from.id === to.id) return reply.code(400).send({ error: 'need two different stations' });
  reply.header('Cache-Control', 'no-store');
  const key = `${from.id}|${to.id}`;
  const hit = journeys.get(key);
  if (hit && Date.now() - hit.at < JOURNEY_TTL_MS) return hit.body;
  const board = await boards.get(stations.apiCode(from.id), from.apiName);
  if (!board) return reply.code(502).send({ error: 'station board unavailable' });
  const leaving = board.entries.filter((e) => e.kind !== 'timing' && e.kind !== 'destination').slice(0, MAX_CANDIDATES);
  // Timetables change rarely; reuse ones fetched in the last few minutes.
  const checked = [] as { e: (typeof leaving)[number]; option: ReturnType<typeof journeyFrom>; towards: boolean }[];
  for (let i = 0; i < leaving.length; i += 4) {
    const batch = leaving.slice(i, i + 4);
    const stops = await Promise.all(batch.map((e) => movements.get(e.trainCode, e.date, 5 * 60_000).catch(() => null)));
    batch.forEach((e, k) => {
      const option = journeyFrom(e, stops[k] ?? null, from.id, to.id);
      checked.push({ e, option, towards: !option && headsTowards(stops[k] ?? null, from.id, to.id, railGraph) });
    });
  }
  const live = checked.flatMap((c) => (c.option ? [c.option] : []));
  // Past what the live board covers, carry on from the timetable. (At busy
  // stations the board is cut at MAX_CANDIDATES trains, which can be well
  // short of 90 minutes, so the timetable picks up from the last one checked.)
  const now = Date.now();
  const lastChecked = leaving.length === MAX_CANDIDATES ? Date.parse(leaving.at(-1)!.scheduledDeparture ?? '') : NaN;
  const liveUntil = Number.isFinite(lastChecked) ? Math.min(lastChecked, now + board.minutes * 60_000) : now + board.minutes * 60_000;
  const liveCodes = new Set(live.map((j) => `${j.trainCode}|${j.date}`));
  const later = timetable.size
    ? timetable.journeys(from.id, to.id, liveUntil + 1, now + JOURNEY_HOURS * 3600_000).filter((j) => !liveCodes.has(`${j.trainCode}|${j.date}`))
    : [];
  const direct = [...live, ...later];
  const body: JourneyResponse = {
    from: from.id, to: to.id, fetchedAt: new Date().toISOString(),
    minutes: timetable.size ? JOURNEY_HOURS * 60 : board.minutes,
    timetableFrom: later.length ? new Date(liveUntil).toISOString() : null,
    journeys: [...live, ...later].slice(0, MAX_JOURNEYS),
    // Only trains heading that way but skipping it (not ones going the other way).
    notStopping: checked.filter((c) => c.towards).map(({ e }) => ({ trainCode: e.trainCode, destination: e.destination, departs: e.expectedDeparture ?? e.scheduledDeparture })),
    connections: changesWorthIt(direct, timetable.size ? timetable.connections(from.id, to.id, now, now + JOURNEY_HOURS * 3600_000) : []),
  };
  journeys.set(key, { at: Date.now(), body });
  if (journeys.size > 500) journeys.delete(journeys.keys().next().value!);
  return body;
});

/**
 * Journeys with a change, where they're worth it: when there's no direct train,
 * or the change gets you there clearly sooner. A change is dropped when a direct
 * train leaves about as late (up to 2 min earlier) and arrives within 5 min of it.
 */
const MAX_CONNECTIONS = 10;
function changesWorthIt(direct: JourneyOption[], changes: ConnectionOption[]): ConnectionOption[] {
  const ms = (iso: string | null) => (iso ? Date.parse(iso) : NaN);
  return changes.filter((c) => !direct.some((d) =>
    ms(d.departs) >= ms(c.departs) - 2 * 60_000 && ms(d.arrives) <= ms(c.arrives) + 5 * 60_000)).slice(0, MAX_CONNECTIONS);
}

// ── Train alarms ──
app.get(`${BASE}/api/push/key`, async (_req, reply) => {
  reply.header('Cache-Control', 'no-cache');
  return { publicKey: pusher.publicKey };
});
app.post<{ Body: { subscription?: unknown; train?: string; date?: string; station?: string } }>(`${BASE}/api/alarms`, {
  bodyLimit: 4096,
}, async (req, reply) => {
  if (!ALERTS) return reply.code(410).send({ error: 'Alerts are switched off for now.' });
  const { subscription, train, date, station } = req.body ?? {};
  if (!validSubscription(subscription)) return reply.code(400).send({ error: "This browser can't get lock-screen alerts." });
  // Running now, or timetabled for that day (an alert for a train that hasn't left yet).
  if (typeof train !== 'string' || typeof date !== 'string' || !knownTrain(train, date)) {
    return reply.code(404).send({ error: "Couldn't find that train." });
  }
  const node = network.nodes[station ?? ''];
  if (!node || node.kind !== 'station') return reply.code(400).send({ error: 'Unknown station.' });
  const name = (node.label ?? node.apiName).replace(/\n/g, ' ');
  const r = await alarms.add(subscription, train, date, node.id, name);
  if (!r.ok) return reply.code(409).send({ error: r.error });
  return {
    id: r.alarm.id, station: node.id, stationName: name, mins: r.mins == null ? null : Math.round(r.mins),
    starts: r.alarm.starts ? new Date(r.alarm.starts).toISOString() : null,
  };
});
app.delete<{ Params: { id: string } }>(`${BASE}/api/alarms/:id`, async (req) => ({ removed: alarms.remove(req.params.id) }));
// Is this alarm still being watched? The page asks now and then, and sets it
// again if not (the server lost it, or its push subscription stopped working).
app.get<{ Params: { id: string } }>(`${BASE}/api/alarms/:id`, async (req, reply) => {
  reply.header('Cache-Control', 'no-store');
  const a = alarms.get(req.params.id);
  if (!a) return reply.code(404).send({ error: 'No such alert.' });
  return { id: a.id, train: a.code, date: a.date, station: a.stationId };
});

// In production, serve the built frontend from web/dist.
const webDist = fileURLToPath(new URL('../../web/dist', import.meta.url));
if (process.env.NODE_ENV === 'production' && existsSync(webDist)) {
  await app.register(fastifyStatic, {
    root: webDist,
    prefix: `${BASE}/`,
    // Serve the .br / .gz copies made at build time (scripts/precompress.mjs).
    preCompressed: true,
    // Vite's hashed bundles never change; everything else revalidates.
    setHeaders: (res, path) => {
      res.setHeader('Cache-Control', /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache');
      // The page is at /trains (no slash, see below), which is outside /trains/sw.js's
      // default scope of /trains/; this lets it cover /trains as well. (`path` is the
      // file actually sent, so usually the precompressed sw.js.br or sw.js.gz.)
      if (/[\\/]sw\.js(\.br|\.gz)?$/.test(path)) res.setHeader('Service-Worker-Allowed', BASE);
    },
  });
  // The page with the latest trains written into it, so the map draws them as soon as
  // its script runs, rather than after a second request (each one is a round trip
  // through jake.ie's Vercel to here). The trains endpoint's ETag goes in too, so the
  // page's first check is a cheap 304. Built and compressed once per snapshot version.
  const pageTemplate = await readFile(`${webDist}/index.html`, 'utf8');
  let page: { version: number; html: string; br?: Buffer; gzip?: Buffer } | null = null;
  const currentPage = () => {
    if (!page || page.version !== version) {
      // "<" escaped, so nothing in the data can close the <script> early.
      const data = JSON.stringify({ tag: `"v${version}"`, snapshot: latest }).replace(/</g, '\\u003c');
      const html = pageTemplate.replace('</body>', `<script id="tt-snapshot" type="application/json">${data}</script>\n</body>`);
      page = { version, html };
    }
    return page;
  };

  // The map at /trains itself (no slash: jake.ie's Next.js strips trailing
  // slashes, so redirecting to /trains/ would loop), and the bare host → map.
  app.get(BASE, async (req, reply) => {
    reply.header('Cache-Control', 'no-cache');
    reply.header('Content-Type', 'text/html; charset=utf-8');
    reply.header('Vary', 'Accept-Encoding');
    const p = currentPage();
    const accepts = String(req.headers['accept-encoding'] ?? '');
    if (/\bbr\b/.test(accepts)) {
      p.br ??= await brotli(p.html, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } });
      return reply.header('Content-Encoding', 'br').send(p.br);
    }
    if (/\bgzip\b/.test(accepts)) {
      p.gzip ??= await gz(p.html, { level: 6 });
      return reply.header('Content-Encoding', 'gzip').send(p.gzip);
    }
    return p.html;
  });
  app.get('/', (_req, reply) => reply.redirect(BASE));
}

// Listen first so the frontend never sees ECONNREFUSED while the first poll runs.
await app.listen({ port: PORT, host: HOST });
// Service updates: irishrail.ie's feed every 5 minutes (it carries live disruptions,
// "suspended between Pearse and Connolly", as well as planned works); X every 2 when
// there's a key (X bills per post, and only new ones are asked for). Not in fixture mode (offline).
if (USE_FIXTURE) {
  // Offline: sample posts (fixtures/updates-x.json, made-up text in Irish Rail's style), dated just now.
  const sample = JSON.parse(await readFile(new URL('../fixtures/updates-x.json', import.meta.url), 'utf8')) as { data: { id: string; text: string; minsAgo: number }[] };
  serviceUpdates.addSample(sample.data.map((p) => ({ id: p.id, text: p.text, created_at: new Date(Date.now() - p.minsAgo * 60_000).toISOString() })));
} else {
  const X_EVERY_MS = Number(process.env.X_POLL_MS ?? 120_000);
  void serviceUpdates.refreshX();
  void serviceUpdates.refreshRss();
  if (serviceUpdates.xEnabled) setInterval(() => void serviceUpdates.refreshX(), X_EVERY_MS).unref();
  setInterval(() => void serviceUpdates.refreshRss(), 5 * 60_000).unref();
  setInterval(() => serviceUpdates.prune(), 3600_000).unref();
}
await poll();
setInterval(poll, USE_FIXTURE ? 60_000 : POLL_MS).unref();
void warmBoards();
setInterval(() => void warmBoards(), WARM_EVERY_MS).unref();
