// Regenerates currentTrains.xml from a pipe-delimited snapshot (snapshot.txt).
// Format per line: Status|Lat|Lon|Code|Direction|PublicMessage (with literal \n)
import { readFileSync, writeFileSync } from 'node:fs';

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const rows = readFileSync(new URL('./snapshot.txt', import.meta.url), 'utf8').trim().split('\n');
const body = rows
  .map((line) => {
    const [status, lat, lon, code, direction, ...msg] = line.split('|');
    return `  <objTrainPositions>
    <TrainStatus>${status}</TrainStatus>
    <TrainLatitude>${lat}</TrainLatitude>
    <TrainLongitude>${lon}</TrainLongitude>
    <TrainCode>${code}</TrainCode>
    <TrainDate>03 Oct 2026</TrainDate>
    <PublicMessage>${esc(msg.join('|'))}</PublicMessage>
    <Direction>${esc(direction)}</Direction>
  </objTrainPositions>`;
  })
  .join('\n');
writeFileSync(
  new URL('./currentTrains.xml', import.meta.url),
  `<?xml version="1.0" encoding="utf-8"?>
<ArrayOfObjTrainPositions xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns="http://api.irishrail.ie/realtime/">
${body}
</ArrayOfObjTrainPositions>
`,
);
console.log(`wrote ${rows.length} trains`);
