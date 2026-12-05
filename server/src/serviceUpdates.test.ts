import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { network } from '@tt/shared';
import { matchPlaces, parseRss, parseXTimeline, ServiceUpdates } from './serviceUpdates.ts';

const sample = JSON.parse(readFileSync(new URL('../fixtures/updates-x.json', import.meta.url), 'utf8')) as { data: { id: string; text: string }[] };
const idOf = (name: string) => Object.values(network.nodes).find((n) => n.kind === 'station' && n.apiName.replace(/^Dublin /, '') === name)!.id;

test('updates name their stations and lines', () => {
  const howth = matchPlaces('DART services delayed due to a signalling fault at Howth Junction & Donaghmede.', network);
  assert.deepEqual(howth.stations, [idOf('Howth Junction')], 'by its map label, and not Howth as well');
  assert.ok(howth.lines.includes('dart'));
  const match = matchPlaces('Lansdowne Road station will close from 18:00. Please use Grand Canal Dock or Sandymount.', network);
  assert.deepEqual(new Set(match.stations), new Set([idOf('Lansdowne Road'), idOf('Grand Canal Dock'), idOf('Sandymount')]));
  // Lines from words alone, and no stations made up from ordinary words.
  const kildare = matchPlaces('Kildare line services are subject to delays between Hazelhatch and Sallins.', network);
  assert.ok(kildare.lines.includes('kildare'));
  assert.ok(kildare.stations.includes(idOf('Sallins')));
  assert.deepEqual(matchPlaces('We apologise for the inconvenience caused this evening.', network), { stations: [], lines: [] });
  // "Connolly" alone doesn't tag every line through it.
  assert.deepEqual(matchPlaces('Delays at Connolly this morning.', network).lines, []);
});

test('X posts: text decoded, linked to the post, matched', () => {
  const us = parseXTimeline({ data: [{ id: '123', text: 'Delays at Howth Junction &amp; Donaghmede', created_at: '2026-11-25T18:00:00.000Z' }] }, 'IrishRail', network);
  assert.equal(us.length, 1);
  assert.equal(us[0]!.text, 'Delays at Howth Junction & Donaghmede');
  assert.equal(us[0]!.url, 'https://x.com/IrishRail/status/123');
  assert.equal(us[0]!.author, '@IrishRail');
  assert.equal(us[0]!.id, 'x:123');
  assert.equal(parseXTimeline({}, 'IrishRail', network).length, 0, 'no new posts: X leaves out "data"');
});

test('RSS notices: title, plain-text body, link, date', () => {
  const xml = `<?xml version="1.0"?><rss><channel><title>Irish Rail</title>
    <item><title>Weekend works: Bray to Greystones</title><link>https://www.irishrail.ie/en-ie/news/works</link>
      <description><![CDATA[<p>No DART between <b>Bray</b> and Greystones on Saturday.</p>]]></description>
      <pubDate>Wed, 25 Nov 2026 09:30:00 GMT</pubDate><guid>works-1</guid></item>
  </channel></rss>`;
  const [u] = parseRss(xml, network);
  assert.equal(u!.title, 'Weekend works: Bray to Greystones');
  assert.equal(u!.text, 'No DART between Bray and Greystones on Saturday.');
  assert.equal(u!.at, '2026-11-25T09:30:00.000Z');
  assert.equal(u!.id, 'rss:works-1');
  assert.ok(u!.lines.includes('dart'));
  assert.ok(u!.stations.includes(idOf('Bray')) && u!.stations.includes(idOf('Greystones')));
});

test('X: looks the account up once, then asks only for posts newer than the last (X bills per post)', async () => {
  const asked: string[] = [];
  let next: unknown = { data: sample.data.slice(1).map((p) => ({ ...p, created_at: new Date().toISOString() })) };
  const fake = (async (url: string, init?: RequestInit) => {
    asked.push(url);
    assert.equal((init!.headers as Record<string, string>).Authorization, 'Bearer tok');
    if (url.includes('/users/by/username/IrishRail')) return Response.json({ data: { id: '15115986' } });
    return Response.json(next);
  }) as typeof fetch;
  const su = new ServiceUpdates({ net: network, bearer: 'tok', fetch: fake });
  assert.equal(await su.refreshX(), 4);
  next = { data: [{ ...sample.data[0]!, created_at: new Date().toISOString() }] };
  assert.equal(await su.refreshX(), 1);
  next = { meta: { result_count: 0 } };
  assert.equal(await su.refreshX(), 0);
  assert.equal(asked.filter((u) => u.includes('/users/by/username/')).length, 1);
  assert.ok(!asked[1]!.includes('since_id'), 'first time: just the latest few');
  assert.match(asked[1]!, /exclude=replies%2Cretweets/);
  assert.match(asked[2]!, /since_id=1990000000000000004/);
  assert.match(asked[3]!, /since_id=1990000000000000005/);
  assert.equal(su.list()[0]!.id, 'x:1990000000000000005', 'newest first');
});

test('X: off without a token; a failed fetch is reported, not thrown', async () => {
  const off = new ServiceUpdates({ net: network });
  assert.equal(off.xEnabled, false);
  assert.equal(await off.refreshX(), 0);
  const failing = new ServiceUpdates({ net: network, bearer: 'tok', fetch: (async () => new Response('', { status: 429 })) as typeof fetch });
  assert.equal(await failing.refreshX(), 0);
  assert.match(failing.lastError!, /429/);
});

test('updates survive a restart: saved, and read back from the store', async () => {
  const rows = new Map<string, unknown>();
  const store = { all: () => [...rows.values()] as never[], put: (u: { id: string }) => { rows.set(u.id, u); }, prune: () => {} };
  const a = new ServiceUpdates({ net: network, store });
  a.addSample([{ id: '7', text: 'Delays at Bray', created_at: new Date().toISOString() }]);
  const b = new ServiceUpdates({ net: network, store });
  assert.equal(b.list()[0]!.text, 'Delays at Bray');
});

test("irishrail.ie's real feed (25 Nov 2026): CDATA titles with trailing spaces, guid with attributes", () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
    <channel>
        <title>Irish Rail — Service Updates</title>
        <lastBuildDate>Wed, 25 Nov 2026 16:15:00 GMT</lastBuildDate>
        <item>
            <title><![CDATA[Limerick Junction to Charleville services have resumed ]]></title>
            <link>https://www.irishrail.ie/en-ie/news/limerick-junction-to-mallow-disruption</link>
            <guid isPermaLink="false">https://www.irishrail.ie/en-ie/news/limerick-junction-to-mallow-disruption</guid>
            <pubDate>Wed, 25 Nov 2026 16:15:00 GMT</pubDate>
            <description><![CDATA[Services have resumed subject to delays ]]></description>
        </item>
        <item>
            <title><![CDATA[Services currently suspended between Pearse and Connolly at the request of Gardaí]]></title>
            <link>https://www.irishrail.ie/en-ie/news/services-currently-suspended-between-pearse-and-connolly-at-the-request-of-gardai</link>
            <guid isPermaLink="false">https://www.irishrail.ie/en-ie/news/services-currently-suspended-between-pearse-and-connolly-at-the-request-of-gardai</guid>
            <pubDate>Wed, 25 Nov 2026 15:02:00 GMT</pubDate>
            <description><![CDATA[]]></description>
        </item>
    </channel>
</rss>`;
  const [a, b] = parseRss(xml, network);
  assert.equal(a!.title, 'Limerick Junction to Charleville services have resumed');
  assert.equal(a!.text, 'Services have resumed subject to delays');
  assert.equal(a!.id, 'rss:https://www.irishrail.ie/en-ie/news/limerick-junction-to-mallow-disruption');
  assert.equal(a!.at, '2026-11-25T16:15:00.000Z');
  assert.equal(b!.title, 'Services currently suspended between Pearse and Connolly at the request of Gardaí');
  assert.equal(b!.text, '');
  assert.deepEqual(new Set(b!.stations), new Set([idOf('Pearse'), idOf('Connolly')]));
});

test('history keeps notices well past the map feed\'s 3 days, newest first', () => {
  const su = new ServiceUpdates({ net: network });
  const now = Date.parse('2026-11-25T12:00:00Z');
  const ago = (d: number) => new Date(now - d * 86_400_000).toISOString();
  su.addSample([{ id: '1', text: 'Old', created_at: ago(40) }, { id: '2', text: 'New', created_at: ago(1) }, { id: '3', text: 'Too old', created_at: ago(400) }]);
  assert.deepEqual(su.list(now).map((u) => u.text), ['New']);
  assert.deepEqual(su.history(90, now).map((u) => u.text), ['New', 'Old']);
  su.prune(now);
  assert.deepEqual(su.history(365, now).map((u) => u.text), ['New', 'Old']);
});

test('RSS notices that drop out of the feed are marked cleared, once; back in the feed, open again', async () => {
  const item = (id: string) => `<item><title>Notice ${id}</title><link>https://www.irishrail.ie/${id}</link><guid>${id}</guid><pubDate>Wed, 25 Nov 2026 08:00:00 GMT</pubDate><description>Delays</description></item>`;
  let items = [item('a'), item('b')];
  const fake = (async () => new Response(`<rss><channel>${items.join('')}</channel></rss>`)) as typeof fetch;
  const su = new ServiceUpdates({ net: network, fetch: fake });
  await su.refreshRss();
  assert.equal(su.history(365).filter((u) => u.until).length, 0);
  items = [item('a')];
  await su.refreshRss();
  const b = su.history(365).find((u) => u.id.endsWith('b'))!;
  assert.ok(b.until, 'b cleared');
  await su.refreshRss();
  assert.equal(su.history(365).find((u) => u.id.endsWith('b'))!.until, b.until, 'cleared time kept');
  assert.ok(!su.history(365).find((u) => u.id.endsWith('a'))!.until);
  items = [item('a'), item('b')];
  await su.refreshRss();
  assert.ok(!su.history(365).find((u) => u.id.endsWith('b'))!.until, 'b open again');
});
