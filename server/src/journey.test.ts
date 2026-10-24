import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { journeyFrom } from './journey.ts';
import { parseMovementsXml } from './movements.ts';
import { stations } from './trains.ts';

// A902: Connolly → Sligo, calling at Drumcondra, Broombridge, Maynooth, Kilcock, Enfield…
const stops = parseMovementsXml(readFileSync(new URL('../fixtures/movements/A902.xml', import.meta.url), 'utf8'), stations);
const entry = (over: object = {}) => ({
  trainCode: 'A902', date: stops[0] ? '03 Oct 2026' : '', origin: 'Dublin Connolly', destination: 'Sligo', originTime: null, destinationTime: null,
  status: 'En Route', lastLocation: null, dueInMins: 5, lateMins: 0, scheduledArrival: null, scheduledDeparture: null,
  expectedArrival: null, expectedDeparture: null, direction: 'Westbound', trainType: 'Train', kind: 'origin', suspect: false, ...over,
}) as never;

test('a train that calls at both stations, in order, is a direct journey', () => {
  const j = journeyFrom(entry(), stops, 'CNLLY', 'MYNTH');
  assert.ok(j);
  assert.equal(j!.destination, 'Sligo');
  assert.ok(j!.minutes! > 0, `journey time ${j!.minutes}`);
  assert.ok(Date.parse(j!.arrives!) > Date.parse(j!.departs!));
});

test('not offered when it doesn\'t stop at the second station, or goes the other way', () => {
  assert.equal(journeyFrom(entry(), stops, 'CNLLY', 'TARA'), null); // never goes there
  assert.equal(journeyFrom(entry(), stops, 'MYNTH', 'CNLLY'), null); // wrong direction
  assert.equal(journeyFrom(entry(), null, 'CNLLY', 'MYNTH'), null); // no timetable yet
});

test('a late departure pushes back the arrival when Irish Rail gives no expected time there', () => {
  const on = journeyFrom(entry(), stops, 'CNLLY', 'MYNTH')!;
  const late = journeyFrom(entry({ scheduledDeparture: on.scheduledDeparture, expectedDeparture: new Date(Date.parse(on.scheduledDeparture!) + 6 * 60_000).toISOString() }), stops.map((s) => ({ ...s, expectedArrival: null })), 'CNLLY', 'MYNTH')!;
  assert.equal(Date.parse(late.arrives!) - Date.parse(late.scheduledArrival!), 6 * 60_000);
});

test('"doesn\'t stop there" only for trains heading that way', async () => {
  const { headsTowards } = await import('./journey.ts');
  const { buildGraph, network } = await import('@tt/shared');
  const g = buildGraph(network);
  // Connolly → Sligo isn't heading for Tara Street (the other way from Connolly).
  assert.equal(headsTowards(stops, 'CNLLY', 'TARA', g), false);
  // Runs straight through Maynooth without stopping: heading there.
  const express = stops.map((s) => (s.nodeId === 'MYNTH' ? { ...s, kind: 'timing' as const } : s));
  assert.equal(headsTowards(express, 'CNLLY', 'MYNTH', g), true);
  // From Maynooth back towards Connolly: been there already.
  assert.equal(headsTowards(stops, 'MYNTH', 'CNLLY', g), false);
});
