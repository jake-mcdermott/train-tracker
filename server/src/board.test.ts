import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BoardCache, fixtureBoardXml, parseStationBoardXml } from './board.ts';

const xml = readFileSync(new URL('../fixtures/stations/TARA.xml', import.meta.url), 'utf8');

test('parses a station board, sorted by expected time', () => {
  const { name, entries } = parseStationBoardXml(xml);
  assert.equal(name, 'Tara Street');
  assert.deepEqual(entries.map((e) => e.trainCode), ['E962', 'E425', 'A904']);
  const e962 = entries[0]!;
  assert.equal(e962.destination, 'Howth');
  assert.equal(e962.dueInMins, 7);
  assert.equal(e962.lateMins, 1);
  assert.equal(e962.scheduledArrival, '2026-10-03T12:11:00.000Z');
  assert.equal(e962.expectedDeparture, '2026-10-03T12:13:00.000Z');
  assert.equal(e962.lastLocation, 'Departed Lansdowne Road');
  assert.equal(e962.kind, 'stop');
});

test('implausibly early expected times are dropped and flagged', () => {
  const a904 = parseStationBoardXml(xml).entries.find((e) => e.trainCode === 'A904')!;
  assert.equal(a904.suspect, true);
  assert.equal(a904.expectedArrival, null);
  assert.equal(a904.expectedDeparture, null);
  assert.equal(a904.lateMins, null);
  assert.ok(a904.scheduledDeparture);
});

test('board cache shares one upstream call between viewers', async () => {
  let calls = 0;
  const cache = new BoardCache(async () => { calls++; return xml; }, 90);
  await Promise.all([cache.get('TARA', 'Tara Street'), cache.get('TARA', 'Tara Street')]);
  await cache.get('TARA', 'Tara Street');
  assert.equal(calls, 1);
});

test('fixture boards come from the sample timetables', async () => {
  const xmlBoard = await fixtureBoardXml(new URL('../fixtures/movements/', import.meta.url), 'TARA');
  const codes = parseStationBoardXml(xmlBoard).entries.map((e) => e.trainCode).sort();
  assert.ok(codes.includes('E857'), `got ${codes}`); // DART heading north through Tara Street
});
