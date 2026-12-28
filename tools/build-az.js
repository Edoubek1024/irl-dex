// Builds az/*.bin, the A to Z order of every active species. iNaturalist's API can't sort by name.
// Each .bin file is a list of species ids (4 bytes each, little-endian) for one type, or "all".
// sizes.json says how many ids each one has, so the app can read them from the end.
//
// 1. Download https://www.inaturalist.org/taxa/inaturalist-taxonomy.dwca.zip (updated monthly).
// 2. Unzip taxa.csv and VernacularNames-english.csv into a folder.
// 3. node tools/build-az.js path/to/that/folder
//
// The download doesn't say which English name is shown when a species has several, so those are
// looked up in the API at about one request a second. That takes roughly 8 minutes.
'use strict';
const fs = require('fs'), path = require('path'), readline = require('readline');
const from = process.argv[2], out = path.join(__dirname, '..', 'az');

function cells(line) {
  const row = []; let cell = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) { if (c !== '"') cell += c; else if (line[i + 1] === '"') { cell += c; i++; } else quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else cell += c;
  }
  row.push(cell);
  return row;
}
const lines = file => readline.createInterface({ input: fs.createReadStream(path.join(from, file)), crlfDelay: Infinity });

// Keep in step with sortKey in app.js.
const sortKey = name => name.normalize('NFD').replace(/[\p{M}\p{Lm}]/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase();

const KINGDOMS = new Set(['Plantae', 'Fungi', 'Chromista', 'Protozoa']);
const CLASSES = new Set(['Insecta', 'Aves', 'Mammalia', 'Reptilia', 'Amphibia', 'Arachnida', 'Actinopterygii']);
const typeOf = (kingdom, phylum, cls) => KINGDOMS.has(kingdom) ? kingdom : CLASSES.has(cls) ? cls : phylum === 'Mollusca' ? phylum : kingdom === 'Animalia' ? kingdom : null;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function shownNames(ids) {
  const url = `https://api.inaturalist.org/v1/taxa?rank=species&is_active=true&locale=en&per_page=100&taxon_id=${ids}`;
  for (let tries = 0; tries < 5; tries++) {
    const res = await fetch(url).catch(() => null);
    if (res?.ok) return (await res.json()).results.map(t => [String(t.id), t.preferred_common_name]);
    await sleep(15000);
  }
  throw new Error('iNaturalist kept refusing: ' + url);
}

(async () => {
  const common = new Map(), several = new Set();
  for await (const line of lines('VernacularNames-english.csv')) {
    const [id, name] = cells(line);
    if (!name) continue;
    if (!common.has(id)) common.set(id, name); else if (common.get(id) !== name) several.add(id);
  }
  const species = [];
  let head;
  for await (const line of lines('taxa.csv')) {
    if (!head) { head = line.split(','); continue; }
    if (!line.includes(',species,')) continue;
    const row = cells(line), get = column => row[head.indexOf(column)];
    if (get('taxonRank') !== 'species') continue;
    species.push({ id: +get('id'), sci: get('scientificName'), type: typeOf(get('kingdom'), get('phylum'), get('class')) });
  }
  const unsure = species.map(s => String(s.id)).filter(id => several.has(id));
  for (let i = 0; i < unsure.length; i += 100) {
    const [names] = await Promise.all([shownNames(unsure.slice(i, i + 100)), sleep(1050)]);
    for (const [id, name] of names) common.set(id, name);
    if (i % 5000 === 0) console.log(`names ${i} of ${unsure.length}`);
  }
  for (const s of species) s.key = sortKey(common.get(String(s.id)) || s.sci);
  species.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : a.id - b.id);
  const groups = { all: species };
  for (const s of species) if (s.type) (groups[s.type] ??= []).push(s);
  fs.mkdirSync(out, { recursive: true });
  for (const [name, list] of Object.entries(groups)) {
    const file = Buffer.alloc(list.length * 4);
    list.forEach((s, i) => file.writeUInt32LE(s.id, i * 4));
    fs.writeFileSync(path.join(out, name + '.bin'), file);
    console.log(name, list.length);
  }
  fs.writeFileSync(path.join(out, 'sizes.json'), JSON.stringify(Object.fromEntries(Object.entries(groups).map(([name, list]) => [name, list.length]))));
})();
