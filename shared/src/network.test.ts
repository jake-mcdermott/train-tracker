import { test } from 'node:test';
import assert from 'node:assert/strict';
import { network } from './network.ts';
import { buildGraph, buildStationIndex, shortestPath, validateNetwork } from './graph.ts';

test('network is structurally valid and octilinear', () => {
  assert.deepEqual(validateNetwork(network), []);
});

test('no two nodes share a position', () => {
  const seen = new Map<string, string>();
  for (const n of Object.values(network.nodes)) {
    const k = `${n.x},${n.y}`;
    assert.ok(!seen.has(k), `${n.id} overlaps ${seen.get(k)}`);
    seen.set(k, n.id);
  }
});

test('every node is used by at least one line', () => {
  const used = new Set(network.lines.flatMap((l) => l.paths.flat()));
  for (const id of Object.keys(network.nodes)) assert.ok(used.has(id), `${id} unused`);
});

test('express hops route through intermediate stations', () => {
  const g = buildGraph(network);
  assert.deepEqual(shortestPath(g, 'CHORC', 'HSTON'), ['CHORC', 'J_ISL', 'HSTON']);
  const p = shortestPath(g, 'MHIDE', 'CNLLY')!;
  assert.equal(p[0], 'MHIDE');
  assert.ok(p.includes('HWTHJ') && p.includes('CTARF'));
  assert.deepEqual(shortestPath(g, 'DCKLS', 'BBRDG'), ['DCKLS', 'J_DCK1', 'J_DCK2', 'J_GLN', 'BBRDG']);
});

test('station names from PublicMessage text resolve', () => {
  const idx = buildStationIndex(network);
  assert.equal(idx.byName('Dublin Connolly')?.id, 'CNLLY');
  assert.equal(idx.byName('Leixlip (Louisa Bridge)')?.id, 'LXLSA');
  assert.equal(idx.byName('Park West and Cherry Orchard')?.id, 'CHORC');
  assert.equal(idx.byName('Dun Laoghaire')?.id, 'DLERY');
  assert.equal(idx.byName('Salthill and Monkstown')?.id, 'SHILL');
  assert.equal(idx.byName('Athlone'), undefined);
  assert.equal(idx.byCode('TARA ')?.id, 'TARA');
  assert.equal(idx.byCode('ADAMF')?.id, 'ADMTN');
  assert.equal(idx.nearest(53.2951, -6.13498)?.id, 'DLERY');
});

test('off-map places resolve to the gateway they enter the map by', () => {
  const idx = buildStationIndex(network);
  assert.equal(idx.place('Sligo'), 'SLIGO');
  assert.equal(idx.place('Boyle'), 'BOYLE');
  assert.equal(idx.byName('Carrick on Shannon')?.id, 'CKOSH');
  assert.equal(idx.byName('Carrick-on-Shannon')?.id, 'CKOSH');
  assert.equal(idx.byName('Dromod')?.id, 'DRMOD');
  assert.equal(idx.place('Belfast'), 'DDALK');
  assert.equal(idx.place('Cork'), 'J_CRK'); // past Portlaoise
  assert.equal(idx.place('Lisduff'), 'J_CRK');
  assert.equal(idx.place('Galway'), 'J_ATH'); // splits off at Portarlington
  assert.equal(idx.place('Westport'), 'J_ATH');
  assert.equal(idx.place('Rosslare Europort'), 'GSTNS');
  assert.equal(idx.place('Dublin Connolly'), 'CNLLY'); // stations win over gateways
  assert.equal(idx.place('Narnia'), undefined);
});

test('trains never turn through a right angle (metro-map style: 45° steps only)', () => {
  // Kept by choice: the tunnel line's turn at Glasnevin, as drawn from the start.
  const allowed = new Set(['kildare|J_GLN']);
  const dir = (a: string, b: string) => {
    const p = network.nodes[a]!, q = network.nodes[b]!;
    const l = Math.hypot(q.x - p.x, q.y - p.y);
    return { x: (q.x - p.x) / l, y: (q.y - p.y) / l };
  };
  for (const line of network.lines) for (const path of line.paths) for (let i = 1; i < path.length - 1; i++) {
    const u = dir(path[i - 1]!, path[i]!), v = dir(path[i]!, path[i + 1]!);
    const turn = Math.acos(Math.max(-1, Math.min(1, u.x * v.x + u.y * v.y))) * 180 / Math.PI;
    if (allowed.has(`${line.id}|${path[i]}`)) continue;
    assert.ok(turn < 50, `${line.id} turns ${turn.toFixed(0)}° at ${path[i]}`);
  }
});

test('station codes are learned from Irish Rail by name, else by position', () => {
  const idx = buildStationIndex(network);
  const r = idx.learnCodes([
    { code: 'CNLLY', name: 'Dublin Connolly', lat: 53.3531, lon: -6.24591 },
    { code: 'TARAS', name: 'Tara Street', lat: 53.347, lon: -6.25425 }, // our id is TARA
    { code: 'DKLND', name: 'Docklands Station', lat: 53.3509, lon: -6.23929 }, // matched by name
    { code: 'XGCDK', name: 'Grand Canal', lat: 53.3397, lon: -6.23773 }, // different name, same place
  ]);
  assert.equal(r.corrected.TARA, 'TARAS');
  assert.equal(r.corrected.GCDK, 'XGCDK');
  assert.equal(idx.apiCode('TARA'), 'TARAS');
  assert.equal(idx.apiCode('CNLLY'), 'CNLLY');
  assert.equal(idx.byCode('TARAS')?.id, 'TARA');
  assert.ok(r.unmatched.includes('HOWTH'));
});

test('issues the server has already corrected are not shown to riders', async () => {
  const { shownIssues } = await import('./types.ts');
  const issues = [
    { kind: 'implausible-early' as const, message: 'Reported 12 min early' }, // e.g. Rosslare trains, padded into Dublin
    { kind: 'before-schedule' as const, message: '' },
    { kind: 'stale' as const, message: '' },
  ];
  assert.deepEqual(shownIssues(issues).map((i) => i.kind), ['stale']);
});
