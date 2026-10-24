// Regenerates getTrainMovementsXML samples consistent with the currentTrains
// snapshot (fixture clock 09:42 on 03 Oct 2026):
//   E857  departed Seapoint, next stop Blackrock (normal)
//   D806  express "arriving" at Harmonstown, which it only passes
//   A902  Connolly → Sligo with mostly off-map stops; departure from Maynooth not yet in the timetable
//   A904  the "63 min early" glitch: empty stock tracked as the 10:45 to Sligo,
//         so the actual departure and every expected time are shifted early
// Columns: order|code|name|type|stopType|schArr|schDep|expArr|expDep|actArr|actDep
import { writeFileSync } from 'node:fs';

const e857 = `1|DLERY|Dun Laoghaire|O|-|00:00:00|09:33:00|00:00:00|09:33:00|09:30:00|09:36:30
2|SHILL|Salthill and Monkstown|S|-|09:35:00|09:35:30|09:38:30|09:38:42|09:38:12|09:39:42
3|SEAPT|Seapoint|S|C|09:37:00|09:37:30|09:40:00|09:40:30|09:40:00|09:41:30
4|BROCK|Blackrock|S|N|09:39:30|09:40:00|09:43:30|09:44:00||
5|BTSTN|Booterstown|S|-|09:41:30|09:42:00|09:45:30|09:46:00||
6|SIDNY|Sydney Parade|S|-|09:44:00|09:44:30|09:48:00|09:48:30||
7|SMONT|Sandymount|S|-|09:46:30|09:47:00|09:50:30|09:51:00||
8|LDWNE|Lansdowne Road|S|-|09:48:30|09:49:00|09:52:30|09:53:00||
9|GCDK|Grand Canal Dock|S|-|09:51:30|09:52:30|09:55:30|09:56:30||
10|DC427||T|-|09:53:30|09:53:30|09:57:30|09:57:30||
11|PERSE|Dublin Pearse|S|-|09:54:30|09:55:30|09:58:30|09:59:30||
12|TARA|Tara Street|S|-|09:57:00|09:58:00|10:01:00|10:02:00||
13|CNLLY|Dublin Connolly|S|-|10:02:00|10:03:00|10:06:00|10:07:00||
14|EWALL||T|-|10:04:30|10:04:30|10:08:30|10:08:30||
15|CTARF|Clontarf Road|S|-|10:06:00|10:06:30|10:10:00|10:10:30||
16|KLSTR|Killester|S|-|10:08:30|10:09:00|10:12:30|10:13:00||
17|HTOWN|Harmonstown|S|-|10:10:30|10:11:00|10:14:30|10:15:00||
18|RAHNY|Raheny|S|-|10:12:30|10:13:00|10:16:30|10:17:00||
19|KBRCK|Kilbarrack|S|-|10:14:30|10:15:00|10:18:30|10:19:00||
20|HWTHJ|Howth Junction|S|-|10:16:30|10:17:00|10:20:30|10:21:00||
21|GRGRD|Clongriffin|S|-|10:18:30|10:19:00|10:22:30|10:23:00||
22|PMNCK|Portmarnock|S|-|10:21:00|10:21:30|10:25:00|10:25:30||
23|MHIDE|Malahide|D|-|10:24:00|00:00:00|10:28:00|00:00:00||`;

const a904 = `1|CNLLY|Dublin Connolly|O|C|00:00:00|10:45:00|00:00:00|09:41:30||09:41:30
2|DCDRA|Drumcondra|S|N|10:50:00|10:51:00|09:47:00|09:48:00||
3|BBRDG|Broombridge|S|-|10:56:00|10:57:00|09:53:00|09:54:00||
4|MYNTH|Maynooth|S|-|11:17:00|11:18:00|10:14:00|10:15:00||
5|KCOCK|Kilcock|S|-|11:24:00|11:25:00|10:21:00|10:22:00||
6|ENFLD|Enfield|S|-|11:34:00|11:35:00|10:31:00|10:32:00||
7|MLGAR|Mullingar|S|-|12:00:00|12:02:00|10:57:00|10:59:00||
8|LFORD|Longford|S|-|12:30:00|12:31:00|11:27:00|11:28:00||
9|SLIGO|Sligo|D|-|13:59:00|00:00:00|12:56:00|00:00:00||`;

// D806: Northern express. Irish Rail reports "Arrived Harmonstown" as it passes,
// but Harmonstown isn't in its calling pattern.
const d806 = `1|CNLLY|Dublin Connolly|O|-|00:00:00|09:30:00|00:00:00|09:30:00|09:28:00|09:32:00
2|HWTHJ|Howth Junction|S|N|09:45:00|09:46:00|09:49:00|09:50:00||
3|GRGRD|Clongriffin|S|-|09:47:00|09:48:00|09:51:00|09:52:00||
4|PMNCK|Portmarnock|S|-|09:50:00|09:51:00|09:54:00|09:55:00||
5|MHIDE|Malahide|S|-|09:55:00|09:56:00|09:59:00|10:00:00||
6|DBATE|Donabate|S|-|09:59:00|10:00:00|10:03:00|10:04:00||
7|DGHDA|Drogheda|D|-|10:32:00|00:00:00|10:36:00|00:00:00||`;

// A902: Connolly → Sligo, between Maynooth and Kilcock; most of its stops are off the map.
const a902 = `1|CNLLY|Dublin Connolly|O|-|00:00:00|09:05:00|00:00:00|09:05:00|09:01:00|09:05:30
2|DCDRA|Drumcondra|S|-|09:10:00|09:11:00|09:10:30|09:11:30|09:10:24|09:11:36
3|BBRDG|Broombridge|S|-|09:16:00|09:17:00|09:16:30|09:17:30|09:16:18|09:17:24
4|MYNTH|Maynooth|S|C|09:37:00|09:38:00|09:38:00|09:39:00|09:37:48|
5|KCOCK|Kilcock|S|N|09:44:00|09:45:00|09:45:00|09:46:00||
6|ENFLD|Enfield|S|-|09:54:00|09:55:00|09:55:00|09:56:00||
7|MLGAR|Mullingar|S|-|10:20:00|10:22:00|10:21:00|10:23:00||
8|LFORD|Longford|S|-|10:50:00|10:51:00|10:51:00|10:52:00||
9|SLIGO|Sligo|D|-|12:19:00|00:00:00|12:20:00|00:00:00||`;

const trains = { A902: ['Dublin Connolly', 'Sligo', a902], E857: ['Dun Laoghaire', 'Malahide', e857], A904: ['Dublin Connolly', 'Sligo', a904], D806: ['Dublin Connolly', 'Drogheda', d806] };

for (const [code, [origin, dest, table]] of Object.entries(trains)) {
const rows = table.split('\n');
const body = rows
  .map((l) => {
    const [o, c, n, t, st, sa, sd, ea, ed, a, d] = l.split('|');
    return `  <objTrainMovements>
    <TrainCode>${code} </TrainCode>
    <TrainDate>03 Oct 2026</TrainDate>
    <LocationCode>${c}</LocationCode>
    <LocationFullName>${n}</LocationFullName>
    <LocationOrder>${o}</LocationOrder>
    <LocationType>${t}</LocationType>
    <TrainOrigin>${origin}</TrainOrigin>
    <TrainDestination>${dest}</TrainDestination>
    <ScheduledArrival>${sa}</ScheduledArrival>
    <ScheduledDeparture>${sd}</ScheduledDeparture>
    <ExpectedArrival>${ea}</ExpectedArrival>
    <ExpectedDeparture>${ed}</ExpectedDeparture>
    <Arrival>${a}</Arrival>
    <Departure>${d}</Departure>
    <AutoArrival>${a ? 1 : ''}</AutoArrival>
    <AutoDepart>${d ? 1 : ''}</AutoDepart>
    <StopType>${st}</StopType>
  </objTrainMovements>`;
  })
  .join('\n');

writeFileSync(
  new URL(`./${code}.xml`, import.meta.url),
  `<?xml version="1.0" encoding="utf-8"?>
<ArrayOfObjTrainMovements xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns="http://api.irishrail.ie/realtime/">
${body}
</ArrayOfObjTrainMovements>
`,
);
console.log(`${code}: wrote ${rows.length} stops`);
}
