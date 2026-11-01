import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import { network } from '@tt/shared';
import type { JourneyResponse, MovementsResponse, Train, TrainsResponse } from '@tt/shared';
import { headsTowards, journeyFrom } from './journey.ts';
import { buildGraph } from '@tt/shared';
import { BoardCache, fixtureBoardXml } from './board.ts';
import { fetchAllStations, fetchCurrentTrains, fetchStationBoardXml, fetchTrainMovementsXml, parseCurrentTrainsXml, type RawTrainPosition } from './irishRail.ts';
import { applyCallingPattern, MovementsCache, parseMovementsXml, rejectImpossiblePosition, retireLostTrain, timingFor } from './movements.ts';
import type { Recorder } from './recorder.ts';
import { TrainTrace } from './trace.ts';
import { hiddenReason, normaliseTrains, StateTracker, stations } from './trains.ts';
import { PlaceBook } from './places.ts';
import { GTFS_URL, Timetable } from './timetable.ts';
import { generateVapidKeys, Pusher, validSubscription } from './push.ts';
import { Alarms } from './alarms.ts';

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
const alarms = new Alarms(
  (sub, msg, topic) => pusher.send(sub, msg, topic),
  (code, date) => movements.get(code, date, 60_000),
  (code, date) => latest.trains.find((t) => t.code === code && t.date === date),
);

// The arrival recorder: every finished train's stop-by-stop times, to SQLite.
// TT_DB sets the file (a Fly volume in production: /data/trains.db); off in
// fixture mode unless TT_DB is given. If the file can't be opened, or this Node
// has no built-in SQLite (it needs 22.5+), the map still runs, just without recording.
const DB_PATH = process.env.TT_DB ?? (USE_FIXTURE ? null : process.env.NODE_ENV === 'production' ? '/data/trains.db' : 'data/trains.db');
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
    app.log.info({ path: DB_PATH }, 'recorder: recording finished trains');
  } catch (err) {
    app.log.warn({ err, path: DB_PATH }, 'recorder: off (database could not be opened)');
  }
}

// What the server made of each train over the last 2 hours (/trains/api/trace/:code).
const trace = new TrainTrace();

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
    const trains = normaliseTrains(raw, tracker, now, Date.parse(now) - (USE_FIXTURE ? fixtureShift : 0));
    attachTimings(trains, Date.now()); // timetable times are already shifted to look live in fixture mode
    trace.record(trains, Date.now(), 'poll');
    latest = { fetchedAt: now, source: USE_FIXTURE ? 'fixture' : 'live', trains };
    if (recorder) {
      recorder.observe(trains, Date.now());
      void recorder.drain().catch((err) => app.log.warn({ err }, 'recorder: drain failed'));
    }
    version++;
    lastError = null;

    movements.retain(new Set(trains.map((t) => `${t.date}|${t.code}`)));
    void alarms.tick().catch((err) => app.log.warn({ err }, 'alarm check failed'));
    const due = trains.filter(needsMovements);
    if (due.length) {
      // Don't hold the snapshot back; fill in timings as movements arrive.
      void movements.refresh(due).then(() => { attachTimings(latest.trains, Date.now()); trace.record(latest.trains, Date.now(), 'movements'); version++; }).catch((err) => app.log.warn({ err }, 'movements refresh failed'));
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
// the latest trains saved. ?days=N (1-365, default 60). Cached for a minute.
let statsCache: { key: number; at: number; body: unknown } | null = null;
app.get(`${BASE}/api/stats`, async (req, reply) => {
  if (!recorder) return reply.code(503).send({ error: 'The recorder is off.' });
  const q = Number((req.query as { days?: string }).days ?? 60);
  const days = Number.isFinite(q) ? Math.min(365, Math.max(1, Math.round(q))) : 60;
  reply.header('Cache-Control', 'no-cache');
  if (!statsCache || statsCache.key !== days || Date.now() - statsCache.at > 60_000) {
    statsCache = { key: days, at: Date.now(), body: recorder.summary(days) };
  }
  return statsCache.body;
});

app.get(`${BASE}/api/health`, async () => ({
  ok: lastError === null, lastError, fetchedAt: latest.fetchedAt, source: latest.source,
  alarms: alarms.size,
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

app.get<{ Params: { code: string } }>(`${BASE}/api/trains/:code/movements`, async (req, reply) => {
  const code = req.params.code.toUpperCase();
  // Only trains in the current snapshot, on their own date: the URL can't make
  // this server fetch arbitrary trains or dates from Irish Rail.
  const date = latest.trains.find((t) => t.code === code)?.date;
  if (!date) return reply.code(404).send({ error: 'unknown train' });
  const stops = await movements.get(code, date, 20_000);
  if (!stops?.length) return reply.code(404).send({ error: 'no movements available' });
  const hit = movements.peek(code, date);
  reply.header('Cache-Control', 'no-store');
  const body: MovementsResponse = { code, date, fetchedAt: new Date(hit?.at ?? Date.now()).toISOString(), stops };
  return body;
});

app.get<{ Params: { code: string } }>(`${BASE}/api/stations/:code/board`, async (req, reply) => {
  const st = stations.byCode(req.params.code);
  if (!st) return reply.code(404).send({ error: 'unknown station' });
  const board = await boards.get(stations.apiCode(st.id), st.apiName);
  if (!board) return reply.code(502).send({ error: 'station board unavailable' });
  reply.header('Cache-Control', 'no-store');
  return board;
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
  const body: JourneyResponse = {
    from: from.id, to: to.id, fetchedAt: new Date().toISOString(),
    minutes: timetable.size ? JOURNEY_HOURS * 60 : board.minutes,
    timetableFrom: later.length ? new Date(liveUntil).toISOString() : null,
    journeys: [...live, ...later].slice(0, MAX_JOURNEYS),
    // Only trains heading that way but skipping it (not ones going the other way).
    notStopping: checked.filter((c) => c.towards).map(({ e }) => ({ trainCode: e.trainCode, destination: e.destination, departs: e.expectedDeparture ?? e.scheduledDeparture })),
  };
  journeys.set(key, { at: Date.now(), body });
  if (journeys.size > 500) journeys.delete(journeys.keys().next().value!);
  return body;
});

// ── Train alarms ──
app.get(`${BASE}/api/push/key`, async (_req, reply) => {
  reply.header('Cache-Control', 'no-cache');
  return { publicKey: pusher.publicKey };
});
app.post<{ Body: { subscription?: unknown; train?: string; date?: string; station?: string } }>(`${BASE}/api/alarms`, {
  bodyLimit: 4096,
}, async (req, reply) => {
  const { subscription, train, date, station } = req.body ?? {};
  if (!validSubscription(subscription)) return reply.code(400).send({ error: "This browser can't get lock-screen alerts." });
  const t = latest.trains.find((x) => x.code === train && x.date === date);
  if (!t) return reply.code(404).send({ error: "That train isn't running now." });
  const node = network.nodes[station ?? ''];
  if (!node || node.kind !== 'station') return reply.code(400).send({ error: 'Unknown station.' });
  const name = (node.label ?? node.apiName).replace(/\n/g, ' ');
  const r = await alarms.add(subscription, t.code, t.date, node.id, name);
  if (!r.ok) return reply.code(409).send({ error: r.error });
  return { id: r.alarm.id, station: node.id, stationName: name, mins: r.mins == null ? null : Math.round(r.mins) };
});
app.delete<{ Params: { id: string } }>(`${BASE}/api/alarms/:id`, async (req) => ({ removed: alarms.remove(req.params.id) }));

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
  // The map at /trains itself (no slash: jake.ie's Next.js strips trailing
  // slashes, so redirecting to /trains/ would loop), and the bare host → map.
  app.get(BASE, (_req, reply) => reply.header('Cache-Control', 'no-cache').sendFile('index.html'));
  app.get('/', (_req, reply) => reply.redirect(BASE));
}

// Listen first so the frontend never sees ECONNREFUSED while the first poll runs.
await app.listen({ port: PORT, host: HOST });
await poll();
setInterval(poll, USE_FIXTURE ? 60_000 : POLL_MS).unref();
