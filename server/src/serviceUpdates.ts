import type { Network, ServiceUpdate } from '@tt/shared';

/**
 * Irish Rail's service updates, gathered for the map's "Service updates" feed.
 *
 *  - X: @IrishRail's own posts (not replies or reposts), the live "DART delayed
 *    at Howth Junction" kind. Needs an X API bearer token (X_BEARER_TOKEN);
 *    X bills per post returned, so only posts newer than the last one seen are
 *    asked for. Off without a token.
 *  - RSS: irishrail.ie's service feed. Free, and live: it carries disruptions as
 *    they happen ("Services currently suspended between Pearse and Connolly at
 *    the request of Gardaí") as well as planned works.
 *
 * Each update is matched to the stations and lines it names, so the map can
 * show it on those stations' boards. Kept in the database when there is one,
 * so a restart doesn't lose the feed or read posts (and pay) twice.
 */

export interface UpdateStore {
  all(): ServiceUpdate[];
  put(u: ServiceUpdate): void;
  prune(olderThanMs: number): void;
}

const X_API = 'https://api.x.com/2';
const RSS_URL = 'https://www.irishrail.ie/rss/service';
/** How long updates stay in the map's feed. */
const SHOW_MS = 3 * 24 * 3600_000;
/** How long they're kept, for the history (jake.ie/punctuality). */
const KEEP_MS = 365 * 24 * 3600_000;
/** The most shown at once. */
const MAX_SHOWN = 60;

// ── Matching an update to the map ──────────────────────────────────────────

/** Words that name a line (not a station): "DART", "Maynooth line", "Rosslare"… */
const LINE_WORDS: [string, RegExp][] = [
  ['dart', /\bDART\b/i],
  ['northern', /\b(northern (commuter|line)|drogheda|dundalk|laytown|balbriggan|skerries|enterprise|belfast)\b/i],
  ['southeastern', /\b(south eastern|rosslare|wexford|gorey|arklow|wicklow)\b/i],
  ['western', /\b(maynooth|m3 parkway|sligo|longford|mullingar|western commuter|dunboyne)\b/i],
  ['kildare', /\b(kildare|south western|heuston|portlaoise|hazelhatch|sallins|newbridge|phoenix park tunnel)\b/i],
];

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Every name a station goes by, longest first ("Dublin Connolly", "Connolly"). */
function stationNames(net: Network): { id: string; name: string; re: RegExp }[] {
  const out: { id: string; name: string; re: RegExp }[] = [];
  for (const n of Object.values(net.nodes)) {
    if (n.kind !== 'station') continue;
    const names = new Set<string>();
    for (const raw of [n.apiName, n.label ?? '']) {
      const s = norm(raw.replace(/\n/g, ' '));
      if (!s) continue;
      names.add(s);
      names.add(s.replace(/^Dublin\s+/i, ''));
      // "Howth Junction & Donaghmede" / "Park West and Cherry Orchard": each half too.
      for (const part of s.split(/\s+(?:&|and)\s+|\s*\/\s*/)) if (part.length > 3) names.add(part);
    }
    for (const name of names) {
      if (name.length < 4) continue;
      // Word boundaries, case-insensitive; "St." and apostrophes left as written.
      out.push({ id: n.id, name, re: new RegExp(`(^|[^\\p{L}])${escapeRe(name)}(?=$|[^\\p{L}])`, 'giu') });
    }
  }
  return out.sort((a, b) => b.name.length - a.name.length);
}

const namesCache = new WeakMap<Network, { id: string; name: string; re: RegExp }[]>();

/** The map stations and lines an update names. */
export function matchPlaces(text: string, net: Network): { stations: string[]; lines: string[] } {
  let names = namesCache.get(net);
  if (!names) { names = stationNames(net); namesCache.set(net, names); }
  // Longest names first, and a shorter one inside a longer match doesn't count:
  // "Howth Junction & Donaghmede" is Howth Junction, not Howth as well.
  const taken: [number, number][] = [];
  const found = new Set<string>();
  for (const n of names) {
    n.re.lastIndex = 0;
    for (const m of text.matchAll(n.re)) {
      const start = m.index! + m[1]!.length, end = start + n.name.length;
      if (taken.some(([a, b]) => start < b && end > a)) continue;
      taken.push([start, end]);
      found.add(n.id);
    }
  }
  const stations = [...found];
  const lines = new Set(LINE_WORDS.filter(([, re]) => re.test(text)).map(([id]) => id));
  // A named station on just one line tells us the line too (not the big
  // interchanges: "Connolly" alone doesn't mean every line through it).
  for (const st of stations) {
    const on = net.lines.filter((l) => l.paths.some((p) => p.includes(st)));
    if (on.length === 1) lines.add(on[0]!.id);
  }
  return { stations, lines: [...lines] };
}

// ── Parsing ────────────────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) =>
    e[0] === '#'
      ? String.fromCodePoint(e[1]?.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
      : ENTITIES[e.toLowerCase()] ?? m);

interface XPost { id: string; text: string; created_at?: string }

/** An X API v2 user-timeline response as updates. Links t.co-shortened by X are kept as they are. */
export function parseXTimeline(json: unknown, username: string, net: Network): ServiceUpdate[] {
  const data = (json as { data?: XPost[] })?.data ?? [];
  return data.map((p) => {
    const text = norm(decode(p.text));
    return {
      id: `x:${p.id}`, source: 'x' as const, author: `@${username}`, text,
      url: `https://x.com/${username}/status/${p.id}`,
      at: p.created_at ?? new Date().toISOString(),
      ...matchPlaces(text, net),
    };
  });
}

/** irishrail.ie's RSS feed as updates. */
export function parseRss(xml: string, net: Network): ServiceUpdate[] {
  const tag = (block: string, name: string) => {
    const m = block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i'));
    if (!m) return '';
    return decode(m[1]!.replace(/^\s*<!\[CDATA\[|\]\]>\s*$/g, '')).trim();
  };
  const out: ServiceUpdate[] = [];
  for (const m of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const block = m[1]!;
    const title = norm(tag(block, 'title'));
    // The description is HTML: plain text for the feed.
    const body = norm(tag(block, 'description').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' '));
    const link = tag(block, 'link');
    const date = Date.parse(tag(block, 'pubDate'));
    if (!title) continue;
    const id = `rss:${tag(block, 'guid') || link || title}`;
    out.push({
      id, source: 'rss', author: 'irishrail.ie', title, text: body,
      url: link || 'https://www.irishrail.ie/en-ie/news/service-updates',
      at: new Date(Number.isFinite(date) ? date : Date.now()).toISOString(),
      ...matchPlaces(`${title} ${body}`, net),
    });
  }
  return out;
}

// ── Fetching ───────────────────────────────────────────────────────────────

export interface ServiceUpdatesOptions {
  net: Network;
  /** X API bearer token; no X posts without it. */
  bearer?: string;
  /** The X account to follow. */
  username?: string;
  store?: UpdateStore;
  fetch?: typeof fetch;
  log?: { warn(o: object, msg: string): void; info(o: object, msg: string): void };
}

export class ServiceUpdates {
  private updates = new Map<string, ServiceUpdate>();
  private xUserId: string | null = null;
  private readonly username: string;
  private readonly get: typeof fetch;
  lastError: string | null = null;

  constructor(private o: ServiceUpdatesOptions) {
    this.username = o.username ?? 'IrishRail';
    this.get = o.fetch ?? fetch;
    for (const u of o.store?.all() ?? []) this.updates.set(u.id, u);
  }

  get xEnabled() { return !!this.o.bearer; }

  /** Newest first, the last few days, at most MAX_SHOWN. */
  list(nowMs = Date.now()): ServiceUpdate[] {
    return [...this.updates.values()]
      .filter((u) => nowMs - Date.parse(u.at) < SHOW_MS)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, MAX_SHOWN);
  }

  /** Everything from the last `days` days, newest first: the disruption history. */
  history(days: number, nowMs = Date.now()): ServiceUpdate[] {
    const ms = Math.min(days * 24 * 3600_000, KEEP_MS);
    return [...this.updates.values()]
      .filter((u) => nowMs - Date.parse(u.at) < ms)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  }

  private add(list: ServiceUpdate[]) {
    let added = 0;
    for (const u of list) {
      const had = this.updates.get(u.id);
      if (had && had.text === u.text && had.title === u.title && !had.until) continue;
      this.updates.set(u.id, u);
      this.o.store?.put(u);
      added++;
    }
    return added;
  }

  /** RSS notices no longer in the feed have been cleared: note when (once). */
  closeGone(inFeed: Set<string>, nowMs = Date.now()) {
    for (const u of this.updates.values()) {
      if (u.source !== 'rss' || u.until || inFeed.has(u.id)) continue;
      const closed = { ...u, until: new Date(nowMs).toISOString() };
      this.updates.set(u.id, closed);
      this.o.store?.put(closed);
    }
  }

  /** Offline sample posts (fixture mode), as if just fetched from X. */
  addSample(posts: XPost[]) { this.add(parseXTimeline({ data: posts }, this.username, this.o.net)); }

  /** Forget anything older than the history keeps. */
  prune(nowMs = Date.now()) {
    for (const [id, u] of this.updates) if (nowMs - Date.parse(u.at) >= KEEP_MS) this.updates.delete(id);
    this.o.store?.prune(nowMs - KEEP_MS);
  }

  /** The newest X post id we have (to ask only for newer ones). */
  private newestXId(): string | null {
    let best: bigint | null = null;
    for (const u of this.updates.values()) {
      if (u.source !== 'x') continue;
      const id = BigInt(u.id.slice(2));
      if (best == null || id > best) best = id;
    }
    return best == null ? null : best.toString();
  }

  private async xGet(path: string): Promise<unknown> {
    const res = await this.get(`${X_API}${path}`, {
      headers: { Authorization: `Bearer ${this.o.bearer}`, 'User-Agent': 'train-tracker (jake.ie)' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`X ${path.split('?')[0]}: HTTP ${res.status}`);
    return res.json();
  }

  /** New posts from the X account (none without a token). */
  async refreshX(): Promise<number> {
    if (!this.o.bearer) return 0;
    try {
      if (!this.xUserId) {
        const u = (await this.xGet(`/users/by/username/${encodeURIComponent(this.username)}`)) as { data?: { id?: string } };
        this.xUserId = u.data?.id ?? null;
        if (!this.xUserId) throw new Error(`X: no account @${this.username}`);
      }
      const since = this.newestXId();
      const q = new URLSearchParams({
        max_results: since ? '50' : '10',
        exclude: 'replies,retweets',
        'tweet.fields': 'created_at',
        ...(since ? { since_id: since } : {}),
      });
      const added = this.add(parseXTimeline(await this.xGet(`/users/${this.xUserId}/tweets?${q}`), this.username, this.o.net));
      this.lastError = null;
      return added;
    } catch (err) {
      this.lastError = (err as Error).message;
      this.o.log?.warn({ err: this.lastError }, 'service updates: X fetch failed');
      return 0;
    }
  }

  /** irishrail.ie's service notices. */
  async refreshRss(): Promise<number> {
    try {
      const res = await this.get(RSS_URL, { headers: { 'User-Agent': 'train-tracker (jake.ie)' }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`RSS: HTTP ${res.status}`);
      const list = parseRss(await res.text(), this.o.net);
      const added = this.add(list);
      this.closeGone(new Set(list.map((u) => u.id)));
      return added;
    } catch (err) {
      this.o.log?.warn({ err: (err as Error).message }, 'service updates: RSS fetch failed');
      return 0;
    }
  }
}
