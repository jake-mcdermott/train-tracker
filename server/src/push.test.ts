import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import type { StopTime, Train } from '@tt/shared';
import { encrypt, generateVapidKeys, Pusher, validSubscription, vapidHeader, type PushSubscriptionJson } from './push.ts';
import { Alarms, liveUpdates, noticeFor, stageNow } from './alarms.ts';
import { trainName } from '@tt/shared';

/** What the browser does with a push message (RFC 8291 §3.4, written out separately from encrypt). */
function browserDecrypt(body: Buffer, uaPrivate: ReturnType<typeof createECDH>, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  assert.equal(rs, 4096);
  assert.equal(idlen, 65);
  const shared = uaPrivate.computeSecret(asPublic);
  const uaPublic = uaPrivate.getPublicKey();
  const prkKey = Buffer.from(hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info'), Buffer.from([0]), uaPublic, asPublic]), 32));
  const cek = Buffer.from(hkdfSync('sha256', prkKey, salt, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm'), Buffer.from([0])]), 16));
  const nonce = Buffer.from(hkdfSync('sha256', prkKey, salt, Buffer.concat([Buffer.from('Content-Encoding: nonce'), Buffer.from([0])]), 12));
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.equal(plain[plain.length - 1], 2, 'last-record delimiter');
  return plain.subarray(0, -1).toString('utf8');
}

function fakeBrowser(host = 'fcm.googleapis.com') {
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  const auth = randomBytes(16);
  const sub: PushSubscriptionJson = {
    endpoint: `https://${host}/fcm/send/abc123`,
    keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') },
  };
  return { ua, auth, sub };
}

test('push: the browser can decrypt what we send', () => {
  const { ua, auth, sub } = fakeBrowser();
  const msg = JSON.stringify({ title: 'Tara Street in 5 min', body: 'The 17:24 to Greystones' });
  assert.equal(browserDecrypt(encrypt(Buffer.from(msg), sub), ua, auth), msg);
});

test('push: the VAPID token is signed with our key, for the push service', () => {
  const keys = generateVapidKeys();
  const header = vapidHeader('https://fcm.googleapis.com/fcm/send/abc', keys, 'https://jake.ie/trains', Date.parse('2026-10-23T18:00:00Z'));
  const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header)!;
  assert.ok(m);
  assert.equal(m[4], keys.publicKey);
  const claims = JSON.parse(Buffer.from(m[2]!, 'base64url').toString());
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.sub, 'https://jake.ie/trains');
  assert.equal(claims.exp, Date.parse('2026-10-24T06:00:00Z') / 1000);
  const raw = Buffer.from(keys.publicKey, 'base64url');
  const pub = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') } });
  assert.ok(verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3]!, 'base64url')));
});

test('push: only real push services are accepted', () => {
  assert.ok(validSubscription(fakeBrowser().sub));
  assert.ok(validSubscription(fakeBrowser('web.push.apple.com').sub));
  assert.ok(validSubscription(fakeBrowser('updates.push.services.mozilla.com').sub));
  assert.ok(!validSubscription(fakeBrowser('169.254.169.254').sub));
  assert.ok(!validSubscription(fakeBrowser('fcm.googleapis.com.evil.example').sub));
  assert.ok(!validSubscription({ ...fakeBrowser().sub, endpoint: 'http://fcm.googleapis.com/x' }));
  assert.ok(!validSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'short', auth: 'x' } }));
});

test('push: a 410 means the subscription is gone', async () => {
  const p = new Pusher(generateVapidKeys(), 'https://jake.ie/trains', (async () => new Response(null, { status: 410 })) as typeof fetch);
  assert.equal(await p.send(fakeBrowser().sub, { title: 'x' }), 'gone');
  const ok = new Pusher(generateVapidKeys(), 'https://jake.ie/trains', (async (_u: unknown, init?: RequestInit) => {
    const h = init!.headers as Record<string, string>;
    assert.equal(h['Content-Encoding'], 'aes128gcm');
    assert.match(h.Authorization!, /^vapid t=/);
    return new Response(null, { status: 201 });
  }) as typeof fetch);
  assert.equal(await ok.send(fakeBrowser().sub, { title: 'x' }, 'alarm-1'), 'sent');
});

// ── Alarms ─────────────────────────────────────────────────────

const T0 = Date.parse('2026-10-23T16:00:00Z'); // 17:00 Irish time
const iso = (minsFromT0: number) => new Date(T0 + minsFromT0 * 60_000).toISOString();
const stop = (o: Partial<StopTime> & { nodeId: string; order: number }): StopTime => ({
  code: o.nodeId, name: o.nodeId, kind: 'stop', scheduledArrival: null, scheduledDeparture: null, expectedArrival: null, expectedDeparture: null,
  actualArrival: null, actualDeparture: null, stopType: null, suspect: false, ...o,
});
const train = (o: Partial<Train>): Train => ({
  code: 'E101', date: '23 Oct 2026', status: 'R', direction: 'Southbound', lat: null, lon: null, service: 'dart',
  origin: 'Howth', destination: 'Greystones', originTime: '16:40', lateMins: 3, reportedLateMins: 3,
  activity: { kind: 'departed', from: 'Connolly', next: 'Tara Street' }, reportedActivity: { kind: 'unknown' }, issues: [],
  position: { fromId: 'CNLLY', toId: 'TARA', path: ['CNLLY', 'TARA'], moving: true, since: iso(0) }, timing: null, publicMessage: '', ...o,
} as Train);

test('alarm stages: countdown, due, arrived, left', () => {
  const s = stop({ nodeId: 'TARA', order: 5, expectedArrival: iso(12), expectedDeparture: iso(13) });
  const far = train({ position: { fromId: 'HOWTH', toId: 'SUTTN', path: [], moving: true, since: iso(0) } } as Partial<Train>);
  assert.deepEqual(stageNow(s, far, 'TARA', T0 - 10 * 60_000).index, -1); // 22 min out: nothing yet
  assert.equal(stageNow(s, far, 'TARA', T0 - 8 * 60_000).index, 0); // 20 min
  assert.equal(stageNow(s, far, 'TARA', T0).index, 1); // 12 min out: 15 reached, 10 not yet
  assert.equal(stageNow(s, far, 'TARA', T0 + 8 * 60_000).index, 3); // 4 min: 5
  assert.equal(stageNow(s, far, 'TARA', T0 + 11.5 * 60_000).index, 4); // due
  const there = train({ activity: { kind: 'arrived', at: 'Tara Street', next: 'Pearse' }, position: { fromId: 'TARA', toId: 'TARA', path: ['TARA'], moving: false, since: iso(12) } } as Partial<Train>);
  assert.equal(stageNow(s, there, 'TARA', T0 + 12 * 60_000).index, 5);
  const gone = train({ activity: { kind: 'departed', from: 'Tara Street', next: 'Pearse' }, position: { fromId: 'TARA', toId: 'PERSE', path: [], moving: true, since: iso(13) } } as Partial<Train>);
  assert.equal(stageNow(s, gone, 'TARA', T0 + 13 * 60_000).index, 6);
  // Missed the report, but it's already at a later stop.
  assert.equal(stageNow(s, far, 'TARA', T0 + 20 * 60_000, [s, stop({ nodeId: 'PERSE', order: 6, actualArrival: iso(15) })]).index, 6);
});

test('alarm notices: super short, the station and when first', () => {
  const s = stop({ nodeId: 'TARA', order: 5, expectedArrival: iso(12), expectedDeparture: iso(13) });
  const t = train({});
  const n = (stage: Parameters<typeof noticeFor>[0], st = s, tr: Train = t, mins: number | null = null) => {
    const x = noticeFor(stage, st, tr, st === s ? 'Tara Street' : 'Greystones', mins);
    return [x.title, x.body];
  };
  assert.deepEqual(n('10', s, t, 9.6), ['Tara Street in 10 min', '3 min late']);
  assert.deepEqual(n('5', s, train({ lateMins: 0 }), 4.2), ['Tara Street in 4 min', 'On time']);
  assert.deepEqual(n('due'), ['Due at Tara Street', '3 min late']);
  assert.deepEqual(n('arrived'), ['At Tara Street', 'Leaves 17:13']);
  assert.deepEqual(n('left'), ['Left Tara Street', '']);
  const end = stop({ nodeId: 'GSTNS', order: 9, kind: 'destination', expectedArrival: iso(50) });
  assert.deepEqual(n('arrived', end), ['Arrived at Greystones', '']);
});

test('train names, for the app: like a platform announcement', () => {
  assert.equal(trainName(train({ service: 'commuter', originTime: '14:25', destination: 'Bray' })), 'The 14:25 Commuter to Bray');
  assert.equal(trainName(train({ service: 'intercity', destination: 'Belfast Lanyon Place' })), 'The 16:40 Enterprise to Belfast Lanyon Place');
  assert.equal(trainName(train({ originTime: null, destination: 'Dublin Connolly' })), 'DART to Connolly');
});

test('alarms: one notification per stage, skipping ones already passed, then done', async () => {
  const sent: { title: string; stage: string }[] = [];
  let now = T0;
  let tr: Train | undefined = train({ position: { fromId: 'HOWTH', toId: 'SUTTN', path: [], moving: true, since: iso(0) } } as Partial<Train>);
  const s = stop({ nodeId: 'TARA', order: 5, expectedArrival: iso(12), expectedDeparture: iso(13) });
  const alarms = new Alarms(
    async (_sub, msg) => { sent.push(msg as { title: string; stage: string }); return 'sent'; },
    async () => [stop({ nodeId: 'HOWTH', order: 1, kind: 'origin' }), s],
    () => tr,
  );
  const sub = fakeBrowser().sub;
  // Set 12 minutes out: 20 and 15 have passed, so no stage is sent yet (just the quiet notification).
  const r = await alarms.add(sub, 'E101', '23 Oct 2026', 'TARA', 'Tara Street', now);
  assert.ok(r.ok);
  await alarms.tick(now);
  assert.deepEqual(sent.map((m) => m.stage), ['live']);
  now = T0 + 2.5 * 60_000; await alarms.tick(now); // 9.5 min
  now += 10_000; await alarms.tick(now); // still in the "10" stage: no repeat
  now = T0 + 7.5 * 60_000; await alarms.tick(now); // 4.5 min
  now = T0 + 11.5 * 60_000; await alarms.tick(now); // due
  tr = train({ activity: { kind: 'arrived', at: 'Tara Street', next: 'Pearse' }, position: { fromId: 'TARA', toId: 'TARA', path: ['TARA'], moving: false, since: iso(12) } } as Partial<Train>);
  now = T0 + 12 * 60_000; await alarms.tick(now);
  tr = train({ position: { fromId: 'TARA', toId: 'PERSE', path: [], moving: true, since: iso(13) } } as Partial<Train>);
  now = T0 + 13 * 60_000; await alarms.tick(now);
  const loud = sent.filter((m) => m.stage !== 'live');
  assert.deepEqual(loud.map((m) => m.stage), ['10', '5', 'due', 'arrived', 'left']);
  assert.equal(loud[0]!.title, 'Tara Street in 10 min');
  // Setting it put the notification up straight away, quietly.
  assert.equal(sent[0]!.stage, 'live');
  assert.equal(alarms.size, 0, 'finished alarms are removed');
});

test('alarms: refused for a station it doesn\'t stop at, or has already reached', async () => {
  const alarms = new Alarms(async () => 'sent', async () => [stop({ nodeId: 'TARA', order: 5, actualArrival: iso(-1), expectedArrival: iso(-1) })], () => undefined);
  const sub = fakeBrowser().sub;
  assert.deepEqual(await alarms.add(sub, 'E101', '23 Oct 2026', 'PERSE', 'Pearse', T0), { ok: false, error: "That train doesn't stop there." });
  assert.equal((await alarms.add(sub, 'E101', '23 Oct 2026', 'TARA', 'Tara Street', T0) as { ok: false }).ok, false);
});

test('alarms: a gone subscription, or a train missing for 20 min, clears the alarm', async () => {
  const s = stop({ nodeId: 'TARA', order: 5, expectedArrival: iso(30) });
  let result: 'sent' | 'gone' = 'gone';
  let tr: Train | undefined = train({});
  const alarms = new Alarms(async () => result, async () => [s], () => tr);
  await alarms.add(fakeBrowser().sub, 'E101', '23 Oct 2026', 'TARA', 'Tara Street', T0);
  await alarms.tick(T0 + 11 * 60_000); // 19 min: sends "20", which comes back 410
  assert.equal(alarms.size, 0);
  result = 'sent';
  await alarms.add(fakeBrowser().sub, 'E101', '23 Oct 2026', 'TARA', 'Tara Street', T0);
  tr = undefined;
  await alarms.tick(T0 + 5 * 60_000);
  assert.equal(alarms.size, 1);
  await alarms.tick(T0 + 26 * 60_000);
  assert.equal(alarms.size, 0);
});

test('alarms: the notification updates quietly as the train moves on (not on iPhone)', async () => {
  type Msg = { stage: string; title: string; body: string; quiet: boolean };
  const sent: Msg[] = [];
  let tr: Train | undefined = train({ activity: { kind: 'departed', from: 'Howth', next: 'Sutton' }, position: { fromId: 'HOWTH', toId: 'SUTTN', path: [], moving: true, since: iso(0) } } as Partial<Train>);
  const s = stop({ nodeId: 'TARA', order: 5, expectedArrival: iso(40) });
  const alarms = new Alarms(async (_sub, msg) => { sent.push(msg as Msg); return 'sent'; }, async () => [s], () => tr);
  await alarms.add(fakeBrowser().sub, 'E101', '23 Oct 2026', 'TARA', 'Tara Street', T0);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(sent.map((m) => [m.stage, m.quiet, m.title]), [['live', true, 'Tara Street in 40 min']]);
  assert.equal(sent[0]!.body, '3 min late');
  await alarms.tick(T0 + 60_000); // nothing new
  tr = train({ activity: { kind: 'arrived', at: 'Sutton', next: 'Bayside' }, position: { fromId: 'SUTTN', toId: 'SUTTN', path: ['SUTTN'], moving: false, since: iso(3) } } as Partial<Train>);
  await alarms.tick(T0 + 3 * 60_000);
  tr = train({ activity: { kind: 'departed', from: 'Sutton', next: 'Bayside' }, position: { fromId: 'SUTTN', toId: 'BYSDE', path: [], moving: true, since: iso(4) } } as Partial<Train>);
  await alarms.tick(T0 + 4 * 60_000);
  assert.deepEqual(sent.slice(1).map((m) => [m.quiet, m.title, m.body]), [
    [true, 'Tara Street in 37 min', '3 min late'],
    [true, 'Tara Street in 36 min', '3 min late'],
  ]);
  // A stage still buzzes.
  await alarms.tick(T0 + 21 * 60_000);
  assert.deepEqual([sent.at(-1)!.stage, sent.at(-1)!.quiet], ['20', false]);

  // iPhone: no quiet updates, just the stages.
  assert.equal(liveUpdates('https://web.push.apple.com/QGx'), false);
  assert.equal(liveUpdates('https://fcm.googleapis.com/fcm/send/x'), true);
  const ios: Msg[] = [];
  tr = train({ activity: { kind: 'departed', from: 'Howth', next: 'Sutton' }, position: { fromId: 'HOWTH', toId: 'SUTTN', path: [], moving: true, since: iso(0) } } as Partial<Train>);
  const iosAlarms = new Alarms(async (_sub, msg) => { ios.push(msg as Msg); return 'sent'; }, async () => [s], () => tr);
  await iosAlarms.add(fakeBrowser('web.push.apple.com').sub, 'E101', '23 Oct 2026', 'TARA', 'Tara Street', T0);
  tr = train({ activity: { kind: 'departed', from: 'Sutton', next: 'Bayside' }, position: { fromId: 'SUTTN', toId: 'BYSDE', path: [], moving: true, since: iso(4) } } as Partial<Train>);
  await iosAlarms.tick(T0 + 4 * 60_000);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(ios.length, 0);
});

test('alarms: set hours ahead on a train that hasn\'t started, it waits, then alerts as normal', async () => {
  type Msg = { stage: string };
  const sent: Msg[] = [];
  let tr: Train | undefined; // not running yet
  // Leaves Howth in 3 hours; due at Tara Street 25 minutes after that.
  const origin = stop({ nodeId: 'HOWTH', order: 1, kind: 'origin', scheduledDeparture: iso(180) });
  const s = stop({ nodeId: 'TARA', order: 5, scheduledArrival: iso(205) });
  const alarms = new Alarms(async (_sub, msg) => { sent.push(msg as Msg); return 'sent'; }, async () => [origin, s], () => tr);
  const r = await alarms.add(fakeBrowser().sub, 'E101', '23 Oct 2026', 'TARA', 'Tara Street', T0);
  assert.ok(r.ok);
  await new Promise((res) => setTimeout(res, 0));
  // Hours away: nothing on the lock screen yet, and not dropped for "missing from the feed".
  assert.equal(sent.length, 0);
  await alarms.tick(T0 + 60 * 60_000);
  await alarms.tick(T0 + 120 * 60_000);
  assert.equal(alarms.size, 1);
  assert.equal(sent.length, 0);
  // An hour before it's due at Tara Street: the quiet notification goes up.
  await alarms.tick(T0 + 146 * 60_000);
  assert.deepEqual(sent.map((m) => m.stage), ['live']);
  // It starts running, and the stages follow.
  tr = train({ lateMins: 0, position: { fromId: 'HOWTH', toId: 'SUTTN', path: [], moving: true, since: iso(180) } } as Partial<Train>);
  await alarms.tick(T0 + 186 * 60_000); // 19 min away (on time)
  assert.deepEqual(sent.map((m) => m.stage), ['live', '20']);
  // Still not in the feed 20 min after it was due to start: dropped.
  tr = undefined;
  await alarms.tick(T0 + 230 * 60_000);
  assert.equal(alarms.size, 0);
});

test("alarm timing follows the train's delay when Irish Rail hasn't updated the stop (the app's one delay rule)", () => {
  // Timetabled at Tara Street in 12 min, and Irish Rail's expected time there still says 12,
  // but the train is running 6 min late: it's really 18 min away.
  const s = stop({ nodeId: 'TARA', order: 5, scheduledArrival: iso(12), expectedArrival: iso(12) });
  const late = train({ lateMins: 6, position: { fromId: 'HOWTH', toId: 'SUTTN', path: [], moving: true, since: iso(0) } } as Partial<Train>);
  const st = stageNow(s, late, 'TARA', T0);
  assert.equal(Math.round(st.mins!), 18);
  assert.equal(st.index, 0, '"20 min", not "15 min" or "10 min"');
  // Irish Rail's own fresh expected time wins when it has one (catching up: 2 min late).
  const fresh = stop({ nodeId: 'TARA', order: 5, scheduledArrival: iso(12), expectedArrival: iso(14) });
  assert.equal(Math.round(stageNow(fresh, late, 'TARA', T0).mins!), 14);
  // The words: the delay at your stop, never "early".
  assert.deepEqual([noticeFor('10', s, late, 'Tara Street', 9.6).body], ['6 min late']);
  assert.equal(noticeFor('10', s, train({ lateMins: -4 }), 'Tara Street', 9.6).body, 'On time');
});

test('alarms survive a restart: saved as they change, carried on from the store', async () => {
  const rows = new Map<string, unknown>();
  const store = {
    all: () => [...rows.values()] as never[],
    put: (a: { id: string }) => { rows.set(a.id, JSON.parse(JSON.stringify(a))); },
    delete: (id: string) => { rows.delete(id); },
  };
  const s = stop({ nodeId: 'TARA', order: 5, expectedArrival: iso(30) });
  const tr = train({ lateMins: 0 });
  const sent: { stage: string }[] = [];
  const first = new Alarms(async () => 'sent', async () => [s], () => tr, store);
  const r = await first.add(fakeBrowser().sub, 'E101', '23 Oct 2026', 'TARA', 'Tara Street', T0);
  assert.ok(r.ok);
  assert.equal(rows.size, 1);
  // A deploy: a new server process reads them back and carries on where it left off.
  const second = new Alarms(async (_sub, msg) => { sent.push(msg as { stage: string }); return 'sent'; }, async () => [s], () => tr, store, T0 + 5 * 60_000);
  assert.equal(second.size, 1);
  assert.ok(second.get(r.ok ? r.alarm.id : ''));
  await second.tick(T0 + 11 * 60_000); // 19 min out
  assert.deepEqual(sent.map((m) => m.stage), ['20']);
  // Removed: gone from the store too.
  second.remove(r.ok ? r.alarm.id : '');
  assert.equal(rows.size, 0);
});

test('push: a 403 (subscribed with other keys) counts as gone, so the page sets the alert afresh', async () => {
  const p = new Pusher(generateVapidKeys(), 'https://jake.ie/trains', (async () => new Response(null, { status: 403 })) as typeof fetch);
  assert.equal(await p.send(fakeBrowser().sub, { title: 'x' }), 'gone');
});
