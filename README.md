# jake.ie/trains

A live, tube-style schematic of Dublin-area trains, built on the
[Irish Rail realtime API](https://api.irishrail.ie/realtime/). Live at
**[jake.ie/trains](https://jake.ie/trains/)**.

It polls Irish Rail every 10 seconds, places each train on the map, and records
every arrival in SQLite. Those records feed the 30-day punctuality page at
[jake.ie/irish-rail-status](https://jake.ie/irish-rail-status).

TypeScript throughout: a [Fastify](https://fastify.dev) server (`server/`), a
[Vite](https://vite.dev) front end (`web/`) and shared network data and types
(`shared/`), with Node's built-in test runner.

## Quick start

```bash
npm install
npm run dev            # API server on :3100 (polls Irish Rail) + Vite on :5173
npm run dev:fixture    # same, but uses the saved sample in server/fixtures (offline)
npm test               # network validation + message parsing tests
npm run photos         # one-off: download the train photos shown in the train panel
```

Open http://localhost:5173/trains/.

Everything lives under `/trains` (the site is jake.ie/trains): the page, its
assets (Vite `base`) and the API (`/trains/api/*`). In the browser code, build
URLs with `api()` / `BASE` from `web/src/base.ts`, never a bare `/api/...`.

Production: `npm run build && npm start` serves the built site and the API from one
Node process on `PORT` (default 3100, bound to `HOST`, default 127.0.0.1).

## Deploying

The app runs on Fly.io as `jake-trains` (London, `fly.toml`): one machine from this
`Dockerfile` that polls Irish Rail and serves `/trains/*`. jake.ie (a separate Fly
app) forwards jake.ie/trains to it, so visitors only ever see jake.ie/trains.
The SQLite database lives on the Fly volume `trains_data`, mounted at `/data`.

A push to `master` runs the tests and type check, then builds the image on the
GitHub runner and deploys it (`.github/workflows/deploy.yml`, secret
`FLY_API_TOKEN`). The machine must stay running: it records arrivals all day.

Check https://jake.ie/trains/api/health shows `"ok": true`.

## Layout

```
shared/   network data + graph helpers + types, used by both sides
  src/network.ts   ← the schematic map: stations, grid coords, label sides, lines
  src/graph.ts     ← shortest paths, station-name matching, network validation
server/   Fastify: polls Irish Rail every 15 s, normalises trains, serves /trains/api/*
  src/irishRail.ts ← API client + XML parsing (no XML dependency)
  src/message.ts   ← parses the free-text PublicMessage
  src/trains.ts    ← places each train on the schematic; tracks state changes
  src/movements.ts ← getTrainMovementsXML: per-stop times, cache, current-hop timing
  src/board.ts     ← station departure boards: parse, sanity-check, cache; fixture builder
  src/time.ts      ← Irish wall-clock times → ISO instants (GMT/IST, past midnight)
web/      Vite + plain TypeScript, renders an SVG
  src/geometry.ts  ← parallel-line bundles, corner rounding, station pills, labels
  src/trainPosition.ts ← where to draw each train right now
  src/panel.ts     ← train panel: live "left X ago / next stop due", stop timetable
  src/board.ts     ← station departure board panel (click a station or its name)
  src/scenery.ts   ← land card, M50, districts, mountains, airport, Phoenix Park
  src/water.ts     ← Dublin Bay, Irish Sea and Liffey (grid coords, wave glyphs)
```

### Endpoints

| Route | Returns |
| --- | --- |
| `GET /api/trains` | `TrainsResponse`: every running train, parsed, with a schematic `position` (or `null` if off-map) |
| `GET /api/trains/:code/movements` | Stop-by-stop timetable for one train: scheduled, expected and actual arrival/departure per stop (`MovementsResponse`) |
| `GET /api/stations/:code/board` | Next 90 minutes at a station (`StationBoard`), from `getStationDataByCodeXML_WithNumMins`, cached 20 s per station |
| `GET /api/network` | The schematic network JSON |
| `GET /api/health` | Last poll status |

## How the map works

- **The schematic is hand-laid** in `shared/src/network.ts` on a grid (origin =
  Connolly, 1 unit = 40 px). Every segment must be horizontal, vertical or 45°;
  `npm test` fails otherwise. To add a station: add a node, then add its id to a
  line's `paths`.
- **Lines are physical routes, not stopping patterns.** The Northern Commuter is
  drawn through DART stations it skips. Junctions/bends are `jn()` nodes.
- **Shared track is drawn as parallel lines.** For each segment the renderer
  follows the lines until they split and puts the one turning right on the right,
  so lines don't cross where they diverge (`geometry.ts → divergence`).

## What the API actually gives us (and the gotchas)

- `getCurrentTrainsXML` lat/lon is **snapped to the last station**, not a real GPS
  position (and is `0,0` for some trains). Real position comes from the
  `PublicMessage`, e.g. `Departed Seapoint next stop Blackrock`, which we parse
  and route along the schematic graph.
- Statuses: `N` not yet departed (“Expected Departure 09:48”), `R` running,
  `T` terminated.
- Lateness is in the message: `(4 mins late)`, negative = early.
- Several Kildare-line stations have duplicate codes (`ADMTN`/`ADAMF`/`ADAMS`,
  `CHORC`/`PWESF`/`PWESS`, …). They're mapped to one node via `altCodes`.
- Station names in messages match `StationDesc` from `getAllStationsXML`; matching
  is done with a normalised name (case, punctuation, “Dublin”, “&”/“and”).
- Intercity trains are shown while they're on mapped track; trains whose
  next stop is off the map (e.g. Drogheda → Dundalk) are hidden.

## Data quality: oddities we guard against

Irish Rail's feed has glitches. Each train carries `issues[]` (and stop times a
`suspect` flag) so the UI can warn and the lateness recorder can **exclude**
bad data. Raw values are kept (`reportedActivity`, `reportedLateMins`).

| Check | Rule (see `SANITY` in `server/src/trains.ts`) | What we do |
| --- | --- | --- |
| `before-schedule` | Reported running but origin departure is >5 min in the future. Seen live: A904, the 11:05 Connolly→Sligo, "departed" at 10:01 (−63) — almost certainly empty stock being moved | Show waiting at origin; drop lateness; banner in panel |
| `implausible-early` | Reported more than 10 min early | Drop the lateness figure |
| `stale` | "Departed X, next Y" unchanged for 20 min | Fade the marker; "No recent update" |
| passing, not stopping | "Arrived/Departed X" where X isn't a calling stop in the timetable (Irish Rail logs every tracking point; e.g. a Northern express "arriving" at Harmonstown) | Activity becomes `passed`; the train keeps moving to its next real stop |
| suspect stop time | Actual/expected departure >5 min, or arrival >10 min, ahead of schedule | Time dropped, shown as "?" in the timetable |

Trains whose off-map origin/destination we know (Sligo, Belfast, Cork,
Rosslare…) are routed through **gateways** in `shared/src/network.ts`, so their
route and line colour are right even before the timetable loads.

Fixtures include the A904 glitch (`server/fixtures/movements/A904.xml`).

## Interpolation and timings

`getTrainMovementsXML` gives, per stop: scheduled, expected and actual
arrival/departure, plus `StopType` C (current) / N (next). The server fetches a
train's movements in the background each time it **departs** a station
(4 at a time, cached), and attaches `timing` to the train:
`departedAt` (actual), `nextScheduledArrival`, `nextExpectedArrival`.

The client moves the train from the actual departure time to the expected
arrival, holding at 95% until Irish Rail reports the arrival. Until movements
arrive (a few seconds), it falls back to a constant schematic speed from when
the server first saw the departure.

Load on Irish Rail: one movements call per train departure across all users —
roughly 20–40 calls/minute at peak on top of the 4/minute position poll.

**Non-stop runs.** For stations a train runs through without stopping, the
movements feed has passing rows ("timing" stops). The server attaches them as
`timing.waypoints` (actual passing time once reported, else expected, else
scheduled plus the current delay), and the map paces the run piece by piece
through them, so the train is never shown stopping where it doesn't call. A
moving train is also never drawn further from its next stop than it was last
frame, so later estimates make it wait rather than jump backwards.

**Terminus arrivals.** Irish Rail often reports the arrival at a terminus (Heuston,
Connolly…) long after the train has pulled in. Once a train heading for its final
stop is more than a minute past its expected arrival, the map draws it in the
station and the panel reads "Arriving at Heuston · due 13:08" instead of sitting
outside on "due now" (`stoppedAt` in `web/src/trainPosition.ts`).

**Train photos.** The feed doesn't say which train works a service, so the panel
picks the photo by route (`stockFor` in `web/src/describe.ts`): DART → DART;
Belfast → Enterprise; Dublin–Cork → Mark 4; every other intercity, P-coded and
Heuston-side commuters → 22000 Class InterCity railcar; other commuters
(Maynooth, M3, Northern line) → 29000 Class. Photos live in
`web/public/trains/<kind>.jpg` (`29000`, `mk4`, `enterprise` are in the repo);
`npm run photos` fetches missing ones (`22000`, `dart`) from Wikimedia Commons
with credits, and never overwrites existing photos unless run with `-- --force`.
A kind with no photo simply shows none, rather than a wrong one.

**Train markers.** A running train is a dark pointed arrow facing its
direction of travel, so it never looks like a round station marker. A station
with trains in it lights up yellow with a small round dot inside; two or more
trains add a count badge, and clicking offers a chooser ("Commuter to
Maynooth · Leaves in 3 min"). Clicking a train opens its panel, which shows its
last known event ("Left Adamstown 3 min ago"); see `web/src/describe.ts`.

**City-centre spacing.** The network is laid out on a compact grid, then
`stretchY` (in `shared/src/network.ts`) opens extra height along two cuts either
side of the Liffey, so the centre has room (for the Luas later). Only vertical
segments cross the cuts, so lines stay octilinear; scenery and water use the
same function. Tweak `CITY_STRETCH` to widen or narrow it.

**Look and feel.** The page lives at jake.ie/trains with a minimal "jake.ie / trains"
header (live dot, train count, last update, theme toggle). Light and dark themes
are CSS custom properties switched by `data-theme` on `<html>`: it follows the
system setting until the visitor picks one, which is remembered. The map carries
its own title block and compass, plus Bull Island and the Poolbeg chimneys.

Fixture mode serves `server/fixtures/movements/E857.xml`, shifted so the
sample looks live; other trains show "timetable not available".

## Next steps

1. **Record arrivals**: on each poll, when a train goes `departed X` → `arrived Y`
   (or its `next` changes), write `(date, train, station, scheduled, actual, late)`
   to SQLite. `StateTracker` in `server/src/trains.ts` is the hook.
   `getTrainMovementsXML?TrainId=E857&TrainDate=03 Oct 2026` gives scheduled and
   actual times per stop, which is the cleaner source for the history.
2. **Lateness distributions** per station / line / hour-of-day from that table.
3. **Better interpolation**: use recorded run times per segment when the
   expected arrival is missing or stale.
4. Station pages (`getStationDataByCodeXML`) and deep links.
