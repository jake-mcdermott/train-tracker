#!/usr/bin/env node
// Downloads one photo per train type from Wikimedia Commons into
// web/public/trains/<type>.jpg and records the photographer + licence in
// web/public/trains/credits.json (shown under the photo in the train panel —
// Commons licences require attribution).
//
//   npm run photos            # only fills in missing photos
//   npm run photos -- --force # re-download all of them
//
// Photos you add yourself (web/public/trains/<type>.jpg) are left alone. If
// they're not your own, add the photographer to credits.json by hand:
//   "commuter": { "author": "…", "license": "CC BY-SA 4.0", "source": "https://…" }
//
// To use a different photo, put its Commons file name in `file` below (the
// bit after "File:" on the photo's Commons page) and run it again.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const OUT = new URL('../web/public/trains/', import.meta.url);
const API = 'https://commons.wikimedia.org/w/api.php';
const UA = 'train-tracker/0.1 (https://jake.ie)';

/**
 * One photo per kind of train (see stockFor in web/src/describe.ts for which
 * services get which). file = preferred photo; categories = fallbacks, tried in
 * order (first clearly-landscape photo wins).
 */
const PHOTOS = {
  // The lead photo of the Wikipedia DART article (an 8520 Class unit at Connolly).
  dart: { label: 'DART', wikiLead: 'Dublin Area Rapid Transit', file: null, categories: ['IÉ 8500, 8510 and 8520 Classes', 'CIÉ 8100 Class'] },
  '22000': { label: '22000 Class InterCity railcar', wikiLead: 'IE 22000 Class', file: null, categories: ['IÉ 22000 Class'] },
  '29000': { label: '29000 Class railcar', file: null, categories: ['IÉ 29000 Class'] },
  mk4: { label: 'Mark 4 (Dublin–Cork)', file: null, categories: ['Iarnród Éireann Mark 4'] },
  enterprise: { label: 'Enterprise (Dublin–Belfast)', file: null, categories: ['Enterprise (train service)'] },
};

async function api(params, base = API) {
  const url = `${base}?${new URLSearchParams({ format: 'json', formatversion: '2', ...params })}`;
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`Commons API ${res.status}`);
  return res.json();
}

async function imageInfo(titles) {
  const data = await api({
    action: 'query', titles: titles.join('|'), prop: 'imageinfo',
    iiprop: 'url|size|extmetadata', iiurlwidth: '800',
  });
  return (data.query?.pages ?? []).filter((p) => p.imageinfo?.[0]);
}

/** The lead image of an English Wikipedia article, as a Commons file title. */
async function wikiLeadImage(article) {
  const data = await api({ action: 'query', titles: article, prop: 'pageimages', piprop: 'name', redirects: '1' }, 'https://en.wikipedia.org/w/api.php');
  const name = data.query?.pages?.[0]?.pageimage;
  return name ? `File:${name}` : null;
}

async function pick(spec) {
  if (spec.wikiLead) {
    const title = await wikiLeadImage(spec.wikiLead);
    const [page] = title ? await imageInfo([title]) : [];
    if (page) return page;
    console.warn(`  no lead image found for "${spec.wikiLead}", trying categories`);
  }
  if (spec.file) {
    const [page] = await imageInfo([`File:${spec.file}`]);
    if (page) return page;
    console.warn(`  "${spec.file}" not found, trying categories`);
  }
  for (const category of spec.categories) {
    const members = await api({ action: 'query', list: 'categorymembers', cmtitle: `Category:${category}`, cmtype: 'file', cmlimit: '30' });
    const titles = (members.query?.categorymembers ?? []).map((m) => m.title).filter((t) => /\.(jpe?g|png)$/i.test(t)).slice(0, 15);
    const pages = titles.length ? await imageInfo(titles) : [];
    // Prefer a clearly landscape photo; it's cropped to a wide banner in the panel.
    const hit = pages.find((p) => p.imageinfo[0].width > p.imageinfo[0].height * 1.25) ?? pages[0];
    if (hit) return hit;
  }
  return null;
}

const strip = (html = '') => html.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();

await mkdir(OUT, { recursive: true });
const force = process.argv.includes('--force');
const creditsFile = new URL('credits.json', OUT);
const credits = existsSync(creditsFile) ? JSON.parse(await readFile(creditsFile, 'utf8')) : {};
for (const [key, spec] of Object.entries(PHOTOS)) {
  process.stdout.write(`${spec.label}… `);
  if (!force && existsSync(new URL(`${key}.jpg`, OUT))) { console.log('already there, skipped'); continue; }
  try {
    const page = await pick(spec);
    if (!page) { console.log('no photo found'); continue; }
    const info = page.imageinfo[0];
    const meta = info.extmetadata ?? {};
    const img = await fetch(info.thumburl ?? info.url, { headers: { 'User-Agent': UA } });
    if (!img.ok) throw new Error(`download ${img.status}`);
    await writeFile(new URL(`${key}.jpg`, OUT), Buffer.from(await img.arrayBuffer()));
    credits[key] = {
      title: page.title,
      author: strip(meta.Artist?.value) || 'Unknown',
      license: strip(meta.LicenseShortName?.value) || 'See source',
      licenseUrl: meta.LicenseUrl?.value ?? null,
      source: info.descriptionurl,
    };
    console.log(`${page.title} — ${credits[key].author}, ${credits[key].license}`);
  } catch (err) {
    console.log(`failed (${err.message})`);
  }
}
await writeFile(new URL('credits.json', OUT), JSON.stringify(credits, null, 2) + '\n');
console.log(`\nDone. Photos are in web/public/trains/ — check them, and swap any you don't like by setting \`file\` in scripts/fetch-train-photos.mjs.`);
