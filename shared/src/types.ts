/**
 * Core types for the schematic network and live train data.
 *
 * Schematic coordinates (x, y) are in abstract grid units, not lat/lon.
 * x grows east, y grows south (same as SVG). Every segment between two
 * consecutive nodes on a path must be octilinear (0°, 45° or 90°) —
 * `validateNetwork` enforces this.
 */

export type LabelSide = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

export interface StationNode {
  kind: 'station';
  /** Irish Rail StationCode, trimmed (the API pads some codes, e.g. "TARA "). */
  id: string;
  /** StationDesc exactly as the API returns it — used to match PublicMessage text. */
  apiName: string;
  /** Display label; may contain "\n" for line breaks. Defaults to apiName. */
  label?: string;
  x: number;
  y: number;
  labelSide: LabelSide;
  lat: number;
  lon: number;
  /** Other API codes that refer to the same physical station (e.g. ADAMF/ADAMS → ADMTN). */
  altCodes?: string[];
}

/** A non-stopping node: a track junction or a bend in the drawing. */
export interface JunctionNode {
  kind: 'junction';
  id: string;
  name: string;
  x: number;
  y: number;
}

export type NetworkNode = StationNode | JunctionNode;

export interface Line {
  id: string;
  name: string;
  colour: string;
  /**
   * Physical routes the line uses, as ordered node ids. A line with branches
   * has several paths; segments shared between paths are drawn once.
   * Paths are track, not stopping patterns — expresses pass through stations.
   */
  paths: string[][];
}

export interface Network {
  nodes: Record<string, NetworkNode>;
  lines: Line[];
  /**
   * Where off-map places join the map, e.g. Sligo → Kilcock, Cork → Kildare.
   * Lets us draw a train's on-map route (and pick its line) from just
   * "Connolly → Sligo", before its timetable has loaded.
   */
  gateways: {
    node: string;
    places: string[];
    /** Sign shown where the line leaves the map, e.g. "To Sligo". */
    label: string;
    /** Trains leave the map here, but no stub or sign is drawn (minor branches, to keep the map clean). */
    quiet?: boolean;
  }[];
}

/* ---------- Live trains ---------- */

/** Irish Rail TrainStatus: N = not yet running, R = running, T = terminated. */
export type TrainStatus = 'N' | 'R' | 'T';

export type TrainActivity =
  | { kind: 'expected'; at: string; departureTime: string }
  | { kind: 'departed'; from: string; next: string }
  | { kind: 'arrived'; at: string; next: string }
  /** Went through a station it doesn't call at (Irish Rail reports these as "Arrived/Departed X"). */
  | { kind: 'passed'; at: string; next: string }
  | { kind: 'terminated'; at: string; time: string }
  | { kind: 'unknown' };

export interface Train {
  code: string;
  date: string;
  status: TrainStatus;
  direction: string;
  lat: number | null;
  lon: number | null;
  /** Service class inferred from the train code prefix. */
  service: 'dart' | 'commuter' | 'intercity' | 'other';
  origin: string | null;
  destination: string | null;
  /** Scheduled origin departure, "HH:MM". */
  originTime: string | null;
  /**
   * Minutes late (negative = early), as reported in the public message.
   * Null when the report was judged implausible — see `issues`; the raw value
   * is kept in `reportedLateMins`.
   */
  lateMins: number | null;
  reportedLateMins: number | null;
  /**
   * What the train is doing (station names as written by Irish Rail).
   * If the report was implausible this is corrected (e.g. back to "expected
   * at origin") and the original is in `reportedActivity`.
   */
  activity: TrainActivity;
  reportedActivity: TrainActivity;
  /** Data-quality problems spotted in this train's reports. Empty = looks fine. */
  issues: TrainIssue[];
  /**
   * Position resolved onto the schematic network, or null if the train is
   * outside the mapped area / its stations are unknown.
   * `path` is the node route from `fromId` to `toId`.
   * `moving` is true between "Departed X" and the next report; the client
   * advances along `path` based on time elapsed since `since`.
   */
  position: {
    fromId: string;
    toId: string;
    path: string[];
    moving: boolean;
    /** ISO time this train was first seen in its current from/to state. */
    since: string;
  } | null;
  /**
   * Real times for the current hop, from getTrainMovementsXML. Null until the
   * server has fetched this train's movements (a few seconds after it moves).
   */
  timing: TrainTiming | null;
  publicMessage: string;
}

export type TrainIssueKind =
  /** Reported running before its scheduled departure from origin (e.g. empty stock moved to a siding). */
  | 'before-schedule'
  /** Reported somewhere it isn't timetabled to reach for over an hour (another train tracked under its code). */
  | 'ahead-of-timetable'
  /** No report for so long that it's well past due at its next stop (often on lines with weak live coverage). */
  | 'lost'
  /** Reported more than a few minutes early — passenger trains don't run that early. */
  | 'implausible-early'
  /** "Departed X, next stop Y" unchanged for a long time — the feed has stopped updating this train. */
  | 'stale';

/**
 * Issues the server has already corrected for (an early "running" report is
 * shown waiting at its first station; an implausibly early lateness is
 * dropped). Nothing left for the rider to worry about, so the map and panel
 * don't flag them; they stay in /api/hidden and the trace.
 */
export const QUIET_ISSUES: ReadonlySet<TrainIssueKind> = new Set(['before-schedule', 'implausible-early']);
/** The issues worth showing a rider. */
export const shownIssues = (issues: readonly TrainIssue[]) => issues.filter((i) => !QUIET_ISSUES.has(i.kind));

export interface TrainIssue {
  kind: TrainIssueKind;
  /** Plain-English explanation for the UI. */
  message: string;
}

export interface TrainTiming {
  /** Actual departure from `position.fromId` (ISO), when the train has left it. */
  departedAt: string | null;
  /** Scheduled / expected arrival at `position.toId` (ISO). */
  nextScheduledArrival: string | null;
  nextExpectedArrival: string | null;
  /** Scheduled / expected departure from `position.fromId` — useful while dwelling. */
  scheduledDeparture: string | null;
  expectedDeparture: string | null;
  /**
   * Stations on this run that the train passes without stopping, in order,
   * with when it passes (or passed) each one. Lets the map pace a non-stop run
   * piece by piece instead of averaging it out.
   */
  waypoints?: Waypoint[];
}

export interface Waypoint {
  /** The station it passes, or for a place between map nodes, the node just before it. */
  nodeId: string;
  /**
   * For a place that isn't on the map (a junction or timing point such as
   * Killucan or Cherryville Junction): the node just after it, and how far
   * along from `nodeId` to `next` it is (0–1, from the timetable's times).
   */
  next?: string;
  frac?: number;
  /** ISO time it passes this point. */
  at: string;
  /** True when Irish Rail has reported the train actually passing. */
  actual: boolean;
}

export type StopKind = 'origin' | 'stop' | 'timing' | 'destination';

/** One row of getTrainMovementsXML. All times are ISO strings or null. */
export interface StopTime {
  code: string;
  name: string;
  order: number;
  kind: StopKind;
  scheduledArrival: string | null;
  scheduledDeparture: string | null;
  expectedArrival: string | null;
  expectedDeparture: string | null;
  actualArrival: string | null;
  actualDeparture: string | null;
  /** Irish Rail's marker: 'C' = current location, 'N' = next stop. */
  stopType: 'C' | 'N' | null;
  /** Network node id if this stop is on the schematic. */
  nodeId: string | null;
  /**
   * True if Irish Rail gave a time here that can't be right (far ahead of
   * schedule); that time has been dropped. Exclude from lateness statistics.
   */
  suspect: boolean;
}

export interface MovementsResponse {
  code: string;
  date: string;
  fetchedAt: string;
  stops: StopTime[];
}

export interface TrainsResponse {
  fetchedAt: string;
  source: 'live' | 'fixture';
  trains: Train[];
}

/* ---------- Station boards ---------- */

/** One train due at a station (getStationDataByCodeXML_WithNumMins). Times are ISO or null. */
export interface BoardEntry {
  trainCode: string;
  date: string;
  origin: string;
  destination: string;
  /** "HH:MM" as Irish Rail gives them. */
  originTime: string | null;
  destinationTime: string | null;
  /** Irish Rail's status text, e.g. "En Route", "No Information". */
  status: string;
  /** e.g. "Departed Lansdowne Road". */
  lastLocation: string | null;
  dueInMins: number | null;
  /** Null when judged implausible (see `suspect`). */
  lateMins: number | null;
  scheduledArrival: string | null;
  scheduledDeparture: string | null;
  expectedArrival: string | null;
  expectedDeparture: string | null;
  direction: string;
  /** "DART", "Train", "Intercity"… as reported. */
  trainType: string;
  /** origin = starts here, destination = terminates here. */
  kind: StopKind;
  /** An expected time was far ahead of schedule and was dropped. */
  suspect: boolean;
}

/* ---------- Journeys (A to B) ---------- */

/** A direct train from one station to another: it calls at both, in that order. */
export interface JourneyOption {
  trainCode: string;
  date: string;
  origin: string;
  /** Where the train itself is going (may be beyond the journey's end). */
  destination: string;
  trainType: string;
  /** Leaves the first station: expected (live) time, else scheduled. ISO. */
  departs: string | null;
  scheduledDeparture: string | null;
  /** Reaches the second station: expected time, else scheduled shifted by the current delay. ISO. */
  arrives: string | null;
  scheduledArrival: string | null;
  lateMins: number | null;
  /** Journey time, minutes. */
  minutes: number | null;
  /** From the published timetable, beyond the live board's 90 minutes: no live times yet. */
  timetabled?: boolean;
}

/** One train of a journey with a change: boarded at `from`, left at `to` (map station ids). */
export interface ConnectionLeg extends JourneyOption {
  from: string;
  to: string;
}

/** A journey with one change of train: A → `via` on the first leg, `via` → B on the second. */
export interface ConnectionOption {
  legs: [ConnectionLeg, ConnectionLeg];
  /** The station you change at (map id). */
  via: string;
  /** Minutes between arriving at `via` and the next train leaving it. */
  changeMins: number;
  /** Leaves the first station, and reaches the last (ISO). */
  departs: string;
  arrives: string;
  /** Door to door, minutes. */
  minutes: number;
  /** From the published timetable (no live times yet). */
  timetabled: boolean;
}

export interface JourneyResponse {
  from: string;
  to: string;
  fetchedAt: string;
  /** Window searched, minutes (live board plus the timetable beyond it). */
  minutes: number;
  /** Departures from this time on come from the timetable rather than live data (ISO). */
  timetableFrom?: string | null;
  journeys: JourneyOption[];
  /** Trains leaving the first station that don't stop at the second. */
  notStopping: { trainCode: string; destination: string; departs: string | null }[];
  /** Journeys with one change of train, where they beat (or stand in for) a direct train. */
  connections?: ConnectionOption[];
}

/** A departure from the published timetable (beyond what Irish Rail's live board covers). */
export interface TimetableDeparture {
  trainCode: string;
  /** Irish Rail's date, "01 Nov 2026". */
  date: string;
  origin: string;
  destination: string;
  /** "HH:MM" it leaves its first station. */
  originTime: string;
  /** Leaves this station (scheduled). ISO. */
  departs: string;
}

/** The rest of the day at a station, from the timetable (/api/stations/:code/timetable). */
export interface StationTimetable {
  code: string;
  from: string;
  until: string;
  departures: TimetableDeparture[];
}

export interface StationBoard {
  code: string;
  name: string;
  fetchedAt: string;
  /** Window the board covers, minutes. */
  minutes: number;
  entries: BoardEntry[];
}

/* ---------- Service updates (Irish Rail's posts and notices) ---------- */

/** One of Irish Rail's service updates: a post on X, or a notice from irishrail.ie. */
export interface ServiceUpdate {
  /** "x:<post id>" or "rss:<guid>". */
  id: string;
  source: 'x' | 'rss';
  /** "@IrishRail" or "irishrail.ie". */
  author: string;
  /** Notices have a title; posts don't. */
  title?: string;
  text: string;
  /** The original post or notice. */
  url: string;
  /** When it was posted (ISO). */
  at: string;
  /** RSS notices: when it left irishrail.ie's feed (ISO), i.e. cleared. Absent while it's still up. */
  until?: string;
  /** Map station ids and line ids it names. */
  stations: string[];
  lines: string[];
}

export interface ServiceUpdatesResponse {
  fetchedAt: string;
  /** Whether X posts are being fetched (needs a key on the server). */
  x: boolean;
  updates: ServiceUpdate[];
}
