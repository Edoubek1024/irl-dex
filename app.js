'use strict';

const API = 'https://api.inaturalist.org';
const PAGE = 100;
const REGION_SIZE = 100; // a region's dex is only its most common species
const MAX_PAGE = 10000 / PAGE; // iNaturalist won't page past 10,000 results
const TYPES = {
  Plantae: ['Plant', '🌿', '47126'], Insecta: ['Insect', '🦋', '47158'], Aves: ['Bird', '🐦', '3'],
  Fungi: ['Fungus', '🍄', '47170'], Mammalia: ['Mammal', '🐾', '40151'], Reptilia: ['Reptile', '🦎', '26036'],
  Amphibia: ['Amphibian', '🐸', '20978'], Arachnida: ['Arachnid', '🕷️', '47119'],
  Actinopterygii: ['Fish', '🐟', '47178'], Mollusca: ['Mollusk', '🐌', '47115'],
  // Crustaceans, myriapods, sharks and rays, and the animal phyla without a type of their own.
  Animalia: ['Other animal', '🦀', '85493,144128,47273,47534,47549,47491,48824,52319,68104,54960,126917,51508,51280,63142,124337,51836,122158,151829,48051,211191,68235,151831,151827,151826,151838,151832'],
  Chromista: ['Kelp & kin', '🌊', '48222'], Protozoa: ['Slime mold & kin', '🦠', '47686'],
};
// Asks observations/species_counts for species rather than groups, leaving out retired names.
const POSTED = { hrank: 'species', taxon_is_active: true };
const ANIMALS = new Set(['Animalia', 'Mollusca', 'Insecta', 'Arachnida', 'Actinopterygii', 'Amphibia', 'Reptilia', 'Aves', 'Mammalia']);
const typeOf = s => TYPES[s.type] || ['Unknown type', '❔'];

const $ = id => document.getElementById(id);
const store = {
  get(key) { try { return JSON.parse(localStorage.getItem('dex:' + key)); } catch { return null; } },
  set(key, value) { try { localStorage.setItem('dex:' + key, JSON.stringify(value)); return true; } catch { return false; } },
};

const state = {
  mode: null,         // 'guest' or 'account', once chosen
  uid: '', email: '', user: null, region: store.get('region'),
  finds: new Map(),   // posted to iNaturalist: id -> species
  marks: {},          // made here: id -> { kind: 'found' | 'cheat', date, species }
  known: new Set(),   // ids posted as of the last visit, used until finds has loaded
  mine: new Map(),    // the user's own photos: id -> photo
  noPhoto: new Set(), // posted without a photo
  animals: new Set(), // which of the known ids are animals
  board: null,        // the account's public leaderboard entry, if it has one
  research: new Set(), // ids iNaturalist has confirmed (Research Grade)
  myPhotos: store.get('myPhotos') ?? true,
  fresh: new Set(), findsLoaded: false, redrawEntry: null, openId: null, findsReady: Promise.resolve(),
  view: 'found', type: '', sort: 'seen', flip: false, q: '',
  list: null, stale: false, // stale: marks changed in Settings since the list was drawn
};
let session = 0, userRun = 0, listRun = 0, entryRun = 0; // let late responses be ignored

// ---------- helpers ----------
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter(c => c != null));
  return node;
}

async function api(path, params = {}) {
  const query = new URLSearchParams({ locale: navigator.language || 'en', ...params });
  let res;
  // When iNaturalist throttles us the browser may only report a failed request, so retry both.
  for (const wait of [4000, 12000, 0]) {
    res = await fetch(`${API}${path.startsWith('/v2/') ? '' : '/v1'}${path}?${query}`).catch(() => null);
    if ((res && res.status !== 429) || !wait || !navigator.onLine) break;
    await new Promise(resolve => setTimeout(resolve, wait));
  }
  if (!res) { throw new Error("Couldn't reach iNaturalist. Check your connection and try again."); }
  if (!res.ok) {
    const err = new Error(res.status === 429
      ? 'iNaturalist is asking us to slow down. Wait a minute and try again.'
      : `iNaturalist returned an error (${res.status}). Try again shortly.`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

const icon = name => el('span', { className: 'icon', ariaHidden: 'true', textContent: name });

function say(id, message, isError = false) {
  $(id).textContent = message;
  $(id).classList.toggle('error', isError);
}

// Only photos with an open license are shown; others fall back to a type icon.
function openPhoto(photo) {
  return photo?.license_code ? { url: photo.medium_url || photo.url?.replace('square', 'medium'), credit: photo.attribution } : null;
}

function slim(taxon) {
  const photo = openPhoto(taxon.default_photo);
  return {
    id: taxon.id, sci: taxon.name, name: taxon.preferred_common_name || taxon.name, type: taxon.iconic_taxon_name,
    seen: taxon.observations_count || 0, extinct: !!taxon.extinct, photo, swap: !photo && !!taxon.default_photo,
  };
}

// Swaps default photos that lack an open license for another photo that has one.
const swapped = new Map(store.get('photos')); // remembered, so repeat visits don't look them up again
async function fillPhotos(species) {
  for (const s of species) if (s.swap && swapped.has(s.id)) { s.swap = false; s.photo = swapped.get(s.id); }
  const bare = species.filter(s => s.swap);
  for (let i = 0; i < bare.length; i += 30) { // the API takes 30 ids at a time
    const { results } = await api('/taxa/' + bare.slice(i, i + 30).map(s => s.id).join(','));
    for (const taxon of results) {
      const match = bare.find(s => s.id === taxon.id);
      if (!match) continue;
      match.swap = false;
      match.photo = openPhoto(taxon.taxon_photos?.map(p => p.photo).find(p => p.license_code));
      swapped.set(match.id, match.photo);
    }
  }
  if (bare.length) store.set('photos', [...swapped].slice(-1000));
}

// Lets "kakapo" match "Kākāpō".
const fold = text => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
// The user's own photo when they want it and have one, otherwise the general photo.
const photoFor = s => (state.myPhotos && isPosted(s.id) && state.mine.get(s.id)) || s.photo;

async function loadMyPhotos(species) {
  if (!state.myPhotos) return;
  const { login } = state.user, run = userRun;
  const want = new Map(species.filter(s => isPosted(s.id) && !state.mine.has(s.id) && !state.noPhoto.has(s.id)).map(s => [s.id, s]));
  if (!want.size) return;
  try {
    // Common species can fill a whole page, so keep asking for the ones still missing.
    for (let tries = 0; want.size && tries < 8; tries++) {
      const { results, total_results } = await api('/v2/observations', {
        user_login: login, photos: true, per_page: 200, taxon_id: [...want.keys()].join(','),
        fields: '(photos:(url:!t,attribution:!t),taxon:(id:!t,ancestor_ids:!t))',
      });
      if (run !== userRun) return;
      for (const { photos, taxon } of results) for (const id of new Set([taxon?.id, ...(taxon?.ancestor_ids || [])])) {
        if (!want.has(id) || !photos?.[0]?.url) continue;
        state.mine.set(id, ownPhoto(photos[0]));
        redrawCard(want.get(id));
        want.delete(id);
      }
      if (results.length >= total_results) { for (const id of want.keys()) state.noPhoto.add(id); break; }
    }
  } catch { /* general photos stand in */ }
  if (run === userRun) store.set('mine:' + login, [...state.mine].slice(-2000));
}
const ownPhoto = photo => ({ url: photo.url.replace('/square.', '/medium.'), credit: photo.attribution, mine: true });

const regionParams = r => r.placeId ? { place_id: r.placeId } : { lat: r.lat, lng: r.lng, radius: r.radius };

// ---------- status ----------
// Confirmed means Research Grade on iNaturalist, or cheated in Settings.
// Unconfirmed is every other find: posted but not Research Grade, or only marked here.
const isPosted = id => state.findsLoaded ? state.finds.has(id) : state.known.has(id);
const isCheated = id => state.marks[id]?.kind === 'cheat' && !state.research.has(+id);
function statusOf(id) {
  if (state.research.has(+id) || isCheated(id)) return 'confirmed';
  return isPosted(id) || state.marks[id] ? 'unconfirmed' : 'missing';
}

// Whether a species belongs on one of the tabs that list finds.
const FOUND_VIEWS = ['found', 'confirmed', 'unconfirmed'];
const belongs = (id, view) => view === 'found' ? statusOf(id) !== 'missing' : statusOf(id) === view;

function foundSpecies(view) {
  const all = new Map(Object.values(state.marks).map(m => [m.species.id, m.species]));
  for (const [id, species] of state.finds) all.set(id, species);
  return [...all.values()].filter(s => belongs(s.id, view));
}

function setMark(species, kind) {
  const next = { ...state.marks };
  const { local, ...saved } = species; // regional counts aren't part of a mark, and firestore.rules refuses them
  const mark = kind ? { kind, date: new Date().toLocaleDateString('en-CA'), species: saved } : null;
  if (mark) next[species.id] = mark; else delete next[species.id];
  if (state.mode === 'account') {
    // If the save is refused, Firestore sends the old marks back through receiveMarks.
    say('save-status', '');
    const before = state.marks[species.id];
    cloud.saveMark(species.id, mark).catch(e => {
      if (!connected && state.mode === 'account') { // not listening yet, so put the old mark back here
        const { [species.id]: _, ...rest } = state.marks;
        receiveMarks(before ? { ...rest, [species.id]: before } : rest);
      }
      for (const id of ['save-status', 'cheat-status']) say(id, "That mark didn't save. " + e.message, true);
    });
  } else if (!store.set('marks:' + state.user.login, next)) throw new Error("Couldn't save. This browser's storage is full or turned off.");
  state.marks = next;
  keepAccount();
}

// Account marks arriving from Firestore: this device's own changes, or another's.
function receiveMarks(marks, saving) {
  const old = state.marks;
  const changed = [...new Set([...Object.keys(old), ...Object.keys(marks)])].filter(id => old[id]?.kind !== marks[id]?.kind);
  state.marks = marks;
  keepAccount();
  if (saving) say('save-status', 'Saving to your account…');
  else if (!$('save-status').classList.contains('error')) say('save-status', '');
  if (!changed.length) return;
  drawScore();
  for (const id of changed) redrawCard((marks[id] || old[id]).species);
  state.redrawEntry?.();
  drawCheat();
}

// ---------- loading finds ----------
async function allFinds(run, progress) {
  const get = page => api('/observations/species_counts', { user_login: state.user.login, hrank: 'species', per_page: 500, page });
  const first = await get(1);
  const species = first.results.map(r => slim(r.taxon));
  const pages = Math.ceil(first.total_results / 500);
  let next = 2;
  progress(species.length, first.total_results);
  const worker = async () => {
    while (next <= pages && run === userRun) {
      const batch = (await get(next++)).results.map(r => slim(r.taxon));
      species.push(...batch);
      progress(batch.length, 0);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return species;
}

// Only the ids, since the species themselves come from allFinds.
async function allResearch(run) {
  const ids = new Set();
  for (let page = 1, pages = 1; page <= pages && run === userRun; page++) {
    const { results, total_results } = await api('/v2/observations/species_counts', {
      user_login: state.user.login, hrank: 'species', quality_grade: 'research', per_page: 500, page, fields: '(taxon:(id:!t))' });
    for (const r of results) ids.add(r.taxon.id);
    pages = Math.ceil(total_results / 500);
  }
  return ids;
}

async function loadFinds() {
  const run = ++userRun;
  const { login } = state.user;
  state.finds = new Map(); state.fresh = new Set();
  state.findsLoaded = false;
  const before = store.get('posted:' + login);
  const confirmedBefore = store.get('research:' + login);
  state.known = new Set(confirmedBefore && before); // older versions didn't save which were confirmed
  state.research = new Set(confirmedBefore);
  state.animals = new Set(store.get('animals:' + login));
  state.mine = new Map(store.get('mine:' + login));
  state.noPhoto = new Set();
  if (state.mode === 'guest') state.marks = store.get('marks:' + login) || {};
  $('trainer-name').textContent = login || (state.mode === 'guest' ? 'Guest' : '');
  if (!login) { // playing without iNaturalist, so there's nothing to fetch
    state.findsLoaded = true;
    $('lens').classList.remove('busy');
    say('finds-status', '');
    return drawScore();
  }
  drawScore();
  say('finds-status', 'Loading your finds…');
  $('lens').classList.add('busy');
  $('refresh').disabled = true;
  let loaded = 0, expected = 0;
  const progress = (more, total) => {
    loaded += more; expected += total;
    if (run === userRun) say('finds-status', `Loading your finds… ${loaded.toLocaleString()} of ${expected.toLocaleString()}`);
  };
  try {
    const [posted, research] = await Promise.all([allFinds(run, progress), allResearch(run)]);
    if (run !== userRun) return;
    for (const species of posted) state.finds.set(species.id, species);
    state.research = research;
    const seen = new Set(before);
    if (before) state.fresh = new Set([...state.finds.keys()].filter(id => !seen.has(id)));
    store.set('posted:' + login, [...state.finds.keys()]);
    store.set('research:' + login, [...research]);
    store.set('animals:' + login, [...state.finds.keys()].filter(isAnimal));
    say('finds-status', state.fresh.size ? `${state.fresh.size.toLocaleString()} new since your last visit!` : '');
    state.findsLoaded = true;
    drawScore();
  } catch (e) {
    if (run !== userRun) return;
    if (!state.known.size) $('found-count').textContent = $('confirmed-count').textContent = '–';
    say('finds-status', "Your iNaturalist finds didn't load. " + e.message, true);
  } finally {
    if (run === userRun) { $('lens').classList.remove('busy'); $('refresh').disabled = false; }
  }
}

const foundIds = () => [...new Set([...(state.findsLoaded ? state.finds.keys() : state.known), ...Object.keys(state.marks).map(Number)])];

function isAnimal(id) {
  const species = state.finds.get(id) || state.marks[id]?.species;
  return species ? ANIMALS.has(species.type) : state.animals.has(id);
}

function drawScore() {
  const ready = state.findsLoaded || state.known.size; // last visit's numbers show while the new ones load
  const found = foundIds();
  $('found-count').textContent = ready ? found.length.toLocaleString() : '…';
  $('confirmed-count').textContent = ready ? found.filter(id => statusOf(id) === 'confirmed').length.toLocaleString() : '…';
  drawPercents();
  queueScore();
}

// How many species have ever been posted, of one type, of all animals or of everything. iNaturalist can take 10 seconds to
// count them, so the answer is kept for a day.
const totals = store.get('totals') || {}; // type -> { count, day }
const counting = new Set(); // types being asked about
async function loadTotal(type = '') {
  const day = new Date().toDateString();
  if (totals[type]?.day === day || counting.has(type)) return;
  counting.add(type);
  try {
    const { total_results } = await api('/observations/species_counts', { ...POSTED, ...(type && { taxon_id: type === 'animals' ? 1 : TYPES[type][2] }), per_page: 0 });
    totals[type] = { count: total_results, day };
    store.set('totals', totals);
    drawPercents();
    if (state.list && !state.list.loading) describeList();
  } catch { /* the last known total stays */ }
  counting.delete(type);
}

function percent(part, whole) {
  const p = part / whole * 100;
  return (!part ? 0 : p < 10 ? +p.toPrecision(2) : part < whole ? Math.min(99, Math.round(p)) : 100) + '%';
}

function drawPercents() {
  const ready = state.findsLoaded || state.known.size, total = totals['']?.count, animals = totals.animals?.count;
  $('dex-total').textContent = total ? total.toLocaleString() : '…';
  $('dex-percent').textContent = ready && total ? percent(foundIds().length, total) : '…';
  $('animal-total').textContent = animals ? animals.toLocaleString() : '…';
  $('animal-percent').textContent = (state.findsLoaded || state.animals.size) && animals ? percent(foundIds().filter(isAnimal).length, animals) : '…';
  $('near-line').hidden = !near;
  $('near-ask').hidden = !!near || !navigator.geolocation;
  if (!near) return;
  $('near-percent').textContent = ready ? percent(near.ids.filter(id => statusOf(id) !== 'missing').length, near.ids.length) : '…';
  $('near-size').textContent = near.ids.length;
}

// ---------- nearby ----------
let near = store.get('near'); // { region, ids } once someone has shared their location
function locate() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject();
    // One decimal (about 11 km) is plenty for a 50 km region and avoids sending an exact position.
    navigator.geolocation.getCurrentPosition(({ coords }) => resolve({
      lat: +coords.latitude.toFixed(1), lng: +coords.longitude.toFixed(1), radius: 50, name: 'within 50 km of you',
    }), reject, { timeout: 15000, maximumAge: 600000 });
  });
}

async function setNear(region) {
  const ids = (await regionTop(region, {})).map(s => s.id);
  near = ids.length ? { region, ids } : null;
  store.set('near', near);
  drawPercents();
}

// Follows someone who moves, but never brings up the browser's location question by itself.
async function refreshNear() {
  if (!near) return;
  const allowed = await navigator.permissions?.query({ name: 'geolocation' }).catch(() => null);
  const region = allowed?.state === 'granted' ? await locate().catch(() => near.region) : near.region;
  await setNear(region).catch(() => { /* the saved list stays */ });
}

// ---------- sorting ----------
// Keep in step with tools/build-az.js.
const sortKey = name => name.normalize('NFD').replace(/[\p{M}\p{Lm}]/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase();

// Each sort's normal order, then its flipped one.
const ORDERS = { seen: ['most common first', 'rarest first'], name: ['A to Z', 'Z to A'], number: ['lowest number first', 'highest number first'] };

function sortSpecies(rows, sort, flip) {
  const keys = sort === 'name' && new Map(rows.map(s => [s, sortKey(s.name)]));
  rows.sort(sort === 'number' ? (a, b) => a.id - b.id
    : sort === 'seen' ? (a, b) => (b.local ?? b.seen) - (a.local ?? a.seen)
    : (a, b) => keys.get(a) < keys.get(b) ? -1 : keys.get(a) > keys.get(b) ? 1 : a.id - b.id);
  return flip ? rows.reverse() : rows;
}

// Every species matching a search, or null if there are more than `most`.
async function everything({ size, most, get }) {
  const first = await get(1);
  if (first.total_results > most) return null;
  const pages = Array.from({ length: Math.max(0, Math.ceil(first.total_results / size) - 1) }, (_, i) => i + 2);
  const results = [...first.results];
  while (pages.length) for (const data of await Promise.all(pages.splice(0, 3).map(get))) results.push(...data.results);
  return [...new Map(results.map(slim).map(s => [s.id, s])).values()];
}

// The most common species in a region, of one type if given. `local` is how often each is seen there.
const regionTops = new Map(); // query -> promise of species
function regionTop(region, taxonFilter) {
  const query = { ...regionParams(region), ...taxonFilter, quality_grade: 'research', hrank: 'species', per_page: REGION_SIZE };
  const key = JSON.stringify(query);
  if (!regionTops.has(key)) {
    regionTops.set(key, api('/observations/species_counts', query)
      .then(d => d.results.map(r => ({ ...slim(r.taxon), local: r.count })))
      .catch(e => { regionTops.delete(key); throw e; }));
  }
  return regionTops.get(key);
}

// Reads one slice of the prebuilt A to Z index (see tools/build-az.js).
const AZ = location.protocol === 'file:' ? 'https://edoubek1024.github.io/irl-dex/az/' : 'az/'; // pages opened as files can't read files
let azSizes = null; // index -> number of ids
async function alphabetical(name, from, flip) {
  const failed = () => new Error("The A to Z list didn't load. Check your connection and try again.");
  let start = from * 4, end = start + PAGE * 4;
  if (flip) { // count back from the end of the file
    azSizes ??= await fetch(AZ + 'sizes.json').then(res => res.json()).catch(() => null);
    if (!azSizes) throw failed();
    const length = azSizes[name] * 4;
    if (start >= length) return [];
    [start, end] = [Math.max(0, length - end), length - start];
  }
  const res = await fetch(`${AZ}${name}.bin`, { headers: { Range: `bytes=${start}-${end - 1}` } }).catch(() => null);
  if (res?.status === 416) return []; // past the end
  if (!res?.ok) throw failed();
  const buffer = await res.arrayBuffer();
  const view = new DataView(res.status === 206 ? buffer : buffer.slice(start, end)); // some servers send the whole file
  const ids = Array.from({ length: Math.floor(view.byteLength / 4) }, (_, i) => view.getUint32(i * 4, true));
  return flip ? ids.reverse() : ids;
}

// ---------- listing species ----------
// Each source returns the next batch: { species, total, done }.
// Species nobody has posted aren't listed.
const posted = taxa => taxa.map(slim).filter(s => s.seen);

function makeSource() {
  const { view, type, sort, flip, q, region } = state;
  const taxonFilter = type ? { taxon_id: TYPES[type][2] } : {};
  const taxa = { rank: 'species', is_active: true, per_page: PAGE, ...taxonFilter };

  const text = fold(q);
  const matches = s => !q || String(s.id) === q || fold(`${s.name} ${s.sci}`).includes(text);
  const foundOnly = FOUND_VIEWS.includes(view);
  const needFinds = async () => {
    await state.findsReady;
    if (!state.findsLoaded) throw Object.assign(new Error('This list may be out of date. Press “Check for new” to try again.'), { final: true });
  };

  if (region) return async () => {
    const top = await regionTop(region, taxonFilter);
    if (foundOnly) await needFinds();
    const species = top.filter(s => matches(s) && (!foundOnly || belongs(s.id, view)));
    return { species: sortSpecies(species, sort, flip), total: top.length, done: true };
  };

  if (foundOnly) {
    let from = 0, rows;
    return async () => {
      await needFinds();
      rows ??= sortSpecies(foundSpecies(view).filter(s => (!type || s.type === type) && matches(s)), sort, flip);
      const species = rows.slice(from, from += PAGE);
      return { species, total: rows.length, done: from >= rows.length };
    };
  }

  if (/^\d+$/.test(q)) return async () => {
    try {
      const { results } = await api('/taxa/' + q);
      const species = posted(results.filter(t => t.rank === 'species'));
      return { species, total: species.length, done: true };
    } catch (e) {
      if ([404, 422].includes(e.status)) return { species: [], total: 0, done: true };
      throw e;
    }
  };

  let page = 0, cursor = 0;

  // iNaturalist can't sort searches, so when there are few enough results, load them all and sort here.
  if (q && (sort !== 'seen' || flip)) {
    let rows, from = 0;
    return async () => {
      rows ??= await everything({ size: 200, most: 1000, get: page => api('/taxa', { ...taxa, q, per_page: 200, page }) });
      if (!rows) return { species: [], total: 0, done: true, tooMany: true };
      if (!from) sortSpecies(rows, sort, flip);
      const species = rows.slice(from, from += PAGE);
      return { species, total: rows.length, done: from >= rows.length };
    };
  }

  if (q) return async () => {
    const data = await api('/taxa', { ...taxa, q, order_by: 'observations_count', order: 'desc', page: page + 1 });
    page++;
    const species = posted(data.results);
    return { species, total: null, done: species.length < data.results.length || data.results.length < PAGE || page >= MAX_PAGE };
  };

  const total = () => totals[type]?.count;
  if (sort === 'name') return async () => {
    const ids = await alphabetical(type || 'all', page * PAGE, flip);
    page++;
    if (!ids.length) return { species: [], total, done: true };
    // The index is in order of English names, so show those.
    const { results } = await api('/taxa', { rank: 'species', is_active: true, per_page: PAGE, locale: 'en', taxon_id: ids.join(',') });
    const found = new Map(posted(results).map(s => [s.id, s]));
    return { species: ids.map(id => found.get(id)).filter(Boolean), total, done: ids.length < PAGE };
  };

  if (sort === 'number') return async () => {
    const data = await api('/taxa', { ...taxa, order_by: 'id', order: flip ? 'desc' : 'asc', ...(cursor && { [flip ? 'id_below' : 'id_above']: cursor }) });
    cursor = data.results.at(-1)?.id;
    return { species: posted(data.results), total, done: data.results.length < PAGE };
  };

  // The plain list would start with everything nobody has posted, so ask for the least posted species.
  if (flip) return async () => {
    const data = await api('/observations/species_counts', { ...POSTED, ...taxonFilter, order: 'asc', per_page: PAGE, page: page + 1 });
    page++;
    return { species: posted(data.results.map(r => r.taxon)), total, done: data.results.length < PAGE };
  };

  return async () => {
    const data = await api('/taxa', { ...taxa, order_by: 'observations_count', order: 'desc', page: page + 1 });
    page++;
    const species = posted(data.results), end = species.length < data.results.length || data.results.length < PAGE;
    return { species, total, done: end || page >= MAX_PAGE, capped: !end && page >= MAX_PAGE };
  };
}

function newList() {
  state.list = { next: makeSource(), rows: [], total: null, done: false, capped: false, q: state.q, view: state.view };
  // The opening list barely changes, so show last visit's copy until the new one arrives.
  const saved = store.get('opening');
  const { view, type, sort, flip, q, region } = state;
  state.list.opening = view === 'found' && sort === 'seen' && !flip && !type && !q && JSON.stringify(['found', state.uid, state.user.login, region]);
  $('grid').replaceChildren(...(saved?.key && saved.key === state.list.opening ? saved.rows : []).map(s => card(s)));
  $('more').hidden = true;
  for (const b of $('tabs').children) b.setAttribute('aria-pressed', b.dataset.view === state.view);
  state.stale = false;
  if ((view === 'all' || view === 'missing') && !q && !region) loadTotal(type);
  return loadMore();
}

const visible = (list, rows) => list.view === 'missing' ? rows.filter(s => statusOf(s.id) === 'missing') : rows;

// iNaturalist takes a while to work this list out.
const rarestOfAll = () => state.flip && state.sort === 'seen' && !state.q && !state.region && ['all', 'missing'].includes(state.view);

async function loadMore() {
  const run = ++listRun;
  const { list } = state;
  $('more').disabled = list.loading = true;
  say('status', rarestOfAll() ? 'Loading the rarest species… This can take 10 seconds or so.' : 'Loading species…');
  const added = [];
  try {
    if (list.view === 'missing') await state.findsReady;
    // Skip past batches where everything is already found, within reason.
    for (let tries = 0; tries < 5 && !list.done && visible(list, added).length < PAGE / 4; tries++) {
      const batch = await list.next();
      if (run !== listRun) return;
      Object.assign(list, { total: batch.total, done: batch.done, capped: !!batch.capped, tooMany: !!batch.tooMany });
      added.push(...batch.species);
      list.rows.push(...batch.species);
    }
  } catch (e) {
    if (run !== listRun) return;
    if (e.final) list.done = true;
    $('grid').append(...visible(list, added).map(s => card(s)));
    $('more').hidden = list.done;
    $('more').disabled = false;
    return say('status', e.message, true);
  }
  const opening = list.opening && list.rows.length === added.length;
  for (const s of added) if (s.swap && swapped.has(s.id)) { s.swap = false; s.photo = swapped.get(s.id); }
  if (opening) redrawAll(); else $('grid').append(...visible(list, added).map(s => card(s)));
  $('more').hidden = list.done;
  $('more').disabled = list.loading = false; // stays true after an error, so its message isn't replaced
  describeList();
  loadMyPhotos(added);
  const bare = added.filter(s => s.swap);
  try { await fillPhotos(bare); } catch { return; /* type icons stand in */ }
  for (const species of bare) if (species.photo) redrawCard(species);
  if (opening) store.set('opening', { key: list.opening, rows: added });
}

function describeList() {
  const { list, region } = state, linked = state.user.login;
  const shown = $('grid').childElementCount;
  if (list.tooMany) return say('status', 'Too many species to sort here. Type more of the name, or sort by rarity with the most common first.');
  const order = state.sort === 'seen' && !state.flip ? '' : ', ' + ORDERS[state.sort][+state.flip];
  if (region && list.total) {
    // “within 50 km of you” reads on its own.
    const place = (region.placeId ? 'in ' : '') + region.name + (state.type ? ` (${TYPES[state.type][0]})` : '');
    const top = list.total < REGION_SIZE ? `${list.total} species recorded ${place}` : `${list.total} most common species ${place}`;
    if (shown) return say('status', (shown === list.total ? `Showing the ${top}` : `Showing ${shown} of the ${top}`) + order + '.');
    if (list.q) return say('status', `No match for “${list.q}” in the ${top}. To search every species, set the region to the whole world.`);
  }
  if (!shown) {
    return say('status', !list.done ? "Everything so far is already found. Press “Show more” to keep looking."
      : list.q ? `No species here match “${list.q}”.`
      : list.view === 'found' ? (region || state.type ? 'You haven’t found any of these yet.' : linked ? 'Nothing found yet. Post a sighting from Seek, or open All and mark the species you’ve found.' : 'Nothing found yet. Open All and mark the species you’ve found.')
      : list.view === 'confirmed' ? (region || state.type ? 'You have nothing confirmed here yet.' : !linked ? 'Nothing confirmed yet. To confirm finds, link iNaturalist in Settings. Finds you mark yourself are under Not confirmed.' : 'Nothing confirmed yet. A find is confirmed when its iNaturalist post reaches Research Grade. Until then it’s under Not confirmed.')
      : list.view === 'unconfirmed' ? !linked ? 'Nothing here. Open All or search for a species, then mark it as found.' : 'Nothing here. Finds that aren’t Research Grade on iNaturalist show up here.'
      : list.view === 'missing' ? 'Nothing missing here. You found them all!'
      : 'No species here.');
  }
  const size = typeof list.total === 'function' ? list.total() : list.total; // the whole world's total can arrive late
  const total = size != null && list.view !== 'missing' ? ` of ${Math.max(size, shown).toLocaleString()}` : '';
  say('status', `Showing ${shown.toLocaleString()}${total} species${order}.` +
    (list.capped ? ' iNaturalist stops this list at 10,000. Pick a type, search, or change the sort to reach the rest.' : ''));
}

// ---------- cards ----------
const number = species => 'No. ' + species.id;

// iNaturalist's photo sizes: square 75px, small 240px, medium 500px.
const sized = (photo, size) => photo?.url?.replace('/medium.', `/${size}.`);

// Pass the picture being replaced as `old` to keep it when nothing changed, so it doesn't flicker.
function picture(species, photo, size, old) {
  const url = sized(photo, size);
  if (url && old?.dataset.url === url) return old;
  const box = el('span', { className: 'pic' });
  if (url) box.dataset.url = url;
  const glyph = () => el('span', { className: 'glyph', textContent: typeOf(species)[1] });
  if (url) {
    const img = el('img', { alt: '', loading: 'lazy', decoding: 'async', src: url });
    // The card's copy is already downloaded, so it fills the frame until the big one arrives.
    if (size === 'medium') box.style.backgroundImage = `url("${sized(photo, 'small')}")`;
    img.onerror = () => {
      if (!photo.mine) return img.replaceWith(glyph());
      state.mine.delete(species.id); // the saved photo is gone, so use the general one
      box.replaceWith(picture(species, species.photo, size));
    };
    box.append(img);
  } else box.append(glyph());
  return box;
}

function card(species, old) {
  const status = statusOf(species.id);
  const missing = status === 'missing';
  const isNew = state.fresh.has(species.id);
  const classes = ['card', missing && 'locked', status === 'unconfirmed' && 'unconfirmed', isNew && 'fresh', state.openId === species.id && 'selected'];
  const node = el('button', { type: 'button', className: classes.filter(Boolean).join(' ') },
    // Missing species are blurred, so the tiniest photo will do.
    picture(species, photoFor(species), missing ? 'square' : 'small', old?.querySelector('.pic')),
    el('span', { className: 'card-text' },
      el('span', { className: 'num', textContent: number(species) }),
      el('span', { className: 'card-name', textContent: species.name })),
    el('span', { className: 'badges' },
      isNew ? el('span', { className: 'badge new', textContent: 'New' }) : null,
      status === 'unconfirmed' ? el('span', { className: 'badge', textContent: 'Unconfirmed' }) : null));
  node.dataset.id = species.id;
  node.onclick = () => openEntry(species);
  return node;
}

function redrawCard(species) {
  const old = $('grid').querySelector(`[data-id="${species.id}"]`);
  if (!old) return;
  const focused = old === document.activeElement;
  const fresh = card(species, old);
  old.replaceWith(fresh);
  if (focused) fresh.focus();
}

function redrawAll() {
  const old = new Map([...$('grid').children].map(node => [node.dataset.id, node]));
  $('grid').replaceChildren(...visible(state.list, state.list.rows).map(s => card(s, old.get(String(s.id)))));
}

// ---------- entry ----------
function rarity(species) {
  const n = species.seen;
  return n >= 50000 ? 'Common' : n >= 5000 ? 'Uncommon' : n >= 500 ? 'Rare' : n >= 10 ? 'Very rare' : n ? 'Legendary' : 'Mythical';
}

function plainText(html) {
  const { body } = new DOMParser().parseFromString(html || '', 'text/html');
  body.querySelectorAll('style, script').forEach(node => node.remove());
  // Some summaries carry Wikipedia's CSS as plain text.
  return body.textContent.replace(/(?:\.mw-parser-output[^{}]*\{[^{}]*\})+/g, '').replace(/\(\s*[;,]\s*/g, '(').trim();
}

function formatDate(iso) {
  return iso ? new Date(iso + 'T12:00:00').toLocaleDateString(undefined, { dateStyle: 'medium' }) : 'Date not recorded';
}

// On wide screens the entry sits in the device's right half; on phones it covers the screen.
const wide = matchMedia('(min-width: 1000px)');
function showEntry() {
  const dialog = $('entry');
  if (wide.matches) dialog.show(); else if (!dialog.open) dialog.showModal();
}
wide.onchange = () => { if ($('entry').open) { $('entry').close(); showEntry(); } };
$('entry-close').onclick = () => $('entry').close();
document.addEventListener('keydown', e => { if (e.key === 'Escape' && wide.matches && $('entry').open) $('entry').close(); });

function selectCard(id) {
  $('grid').querySelector(`[data-id="${id}"]`)?.classList.toggle('selected', id === state.openId);
}

function openEntry(species) {
  const run = ++entryRun;
  const dialog = $('entry');
  const { region } = state;
  const posted = isPosted(species.id);
  let revealed = statusOf(species.id) !== 'missing', info = null, sightings = null, months = null, problem = '';

  const button = (text, iconName, onclick, className = '') =>
    el('button', { type: 'button', onclick, className: 'btn ' + className }, icon(iconName), text);
  const mark = kind => () => {
    problem = '';
    try { setMark(species, kind); if (kind) revealed = true; }
    catch (e) { problem = e.message; }
    drawScore();
    redrawCard(species);
    draw();
  };

  const draw = () => {
    const status = statusOf(species.id);
    const onSite = isPosted(species.id);
    const marked = state.marks[species.id];
    const cheated = isCheated(species.id);
    const mine = sightings?.results[0];
    const own = state.myPhotos && onSite && (state.mine.get(species.id) || (mine?.photos?.[0] && ownPhoto(mine.photos[0])));
    const photo = own || species.photo || openPhoto(info?.taxon_photos?.map(p => p.photo).find(p => p.license_code));

    const facts = el('dl', { className: 'facts' });
    const fact = (k, v, wide) => facts.append(el('div', { className: wide ? 'wide' : '' }, el('dt', { textContent: k }), el('dd', { textContent: v })));
    if (mine) {
      fact('First found', formatDate(mine.observed_on));
      fact('Times posted', sightings.total_results.toLocaleString());
      if (mine.place_guess) fact('Where', mine.place_guess, true);
    }
    if (marked && !onSite) fact('Marked', formatDate(marked.date));
    if (region && species.local) fact('Sightings in this region', species.local.toLocaleString());
    fact('Sightings worldwide', species.seen ? species.seen.toLocaleString() : 'None yet');
    if (months) fact('Best months here', months);

    const actions = [];
    if (!revealed) actions.push(button('Reveal photo', 'visibility', () => { revealed = true; draw(); }));
    if (status === 'missing') actions.push(button('Mark as found (not confirmed)', 'add_a_photo', mark('found'), 'yellow'));
    if (marked && (!onSite || cheated)) actions.push(button('Remove my mark', 'undo', mark(null)));

    const statusChip = status === 'missing' ? ['help', 'Not found yet']
      : cheated ? ['terminal', 'Confirmed by cheat'] : status === 'confirmed' ? ['check_circle', 'Confirmed']
      : ['help', 'Found, not confirmed'];
    const summary = plainText(info?.wikipedia_summary);
    const hadFocus = $('entry-screen').contains(document.activeElement);

    $('entry-title').textContent = status === 'missing' ? 'No signal' : 'Scan match';
    dialog.className = revealed ? '' : 'locked';
    $('entry-screen').replaceChildren(
      el('div', { className: 'top' },
        el('div', { className: 'finder' },
          el('div', { className: 'split' }, el('span', { className: 'tag', textContent: revealed ? 'Target locked' : 'Not found yet' })),
          el('div', { className: 'frame' }, picture(species, photo, revealed ? 'medium' : 'small', $('entry-screen').querySelector('.pic')))),
        el('div', { className: 'identity' },
          el('span', { className: 'num', textContent: number(species) }),
          el('h2', { id: 'entry-name', textContent: species.name }),
          el('p', { className: 'sci', textContent: species.sci }),
          el('div', { className: 'chips' },
            el('span', { className: 'chip', textContent: `${typeOf(species)[1]} ${typeOf(species)[0]}` }),
            el('span', { className: 'chip' }, icon('stars'), rarity(species)),
            species.extinct ? el('span', { className: 'chip', textContent: 'Extinct' }) : null,
            el('span', { className: 'chip ' + status }, icon(statusChip[0]), el('span', { textContent: statusChip[1] }))))),
      ...[
        problem ? el('p', { className: 'hint error', textContent: problem }) : null,
        actions.length ? el('div', { className: 'actions' }, ...actions) : null,
        el('div', { className: 'panel' }, el('div', { className: 'panel-title' }, 'Field telemetry', icon('analytics')), facts),
        el('div', { className: 'notes' }, el('h3', { className: 'tag', textContent: 'Field notes' }),
          el('p', { textContent: summary || (info ? 'No entry text for this species yet.' : problem ? '' : 'Loading entry…') })),
        el('a', { className: 'btn blue', href: `https://www.inaturalist.org/taxa/${species.id}`, target: '_blank', rel: 'noopener' }, 'View on iNaturalist', icon('open_in_new')),
        revealed && photo?.credit ? el('p', { className: 'credit', textContent: 'Photo: ' + photo.credit }) : null,
        summary ? el('p', { className: 'credit', textContent: 'Entry text: Wikipedia, CC BY-SA' }) : null,
      ].filter(Boolean));
    if (hadFocus) $('entry-close').focus({ preventScroll: true }); // the pressed button was just replaced
  };

  const last = state.openId;
  state.openId = species.id;
  state.redrawEntry = draw;
  draw();
  $('entry-screen').scrollTop = 0;
  selectCard(last);
  selectCard(species.id);
  dialog.onclose = () => {
    if (dialog.open) return; // only switching between layouts
    state.redrawEntry = state.openId = null;
    selectCard(species.id);
    $('grid').querySelector(`[data-id="${species.id}"]`)?.focus();
  };
  showEntry();

  const update = (promise, apply) => promise.then(apply).catch(e => { problem = e.message; })
    .then(() => { if (run === entryRun && dialog.open) draw(); });
  update(api('/taxa/' + species.id), d => { info = d.results[0]; });
  if (posted) update(api('/observations', {
    user_login: state.user.login, taxon_id: species.id, per_page: 1, order_by: 'observed_on', order: 'asc',
  }), d => { sightings = d; });
  if (region) update(api('/observations/histogram', {
    ...regionParams(region), taxon_id: species.id, quality_grade: 'research', date_field: 'observed', interval: 'month_of_year',
  }), d => {
    const top = Object.entries(d.results.month_of_year).filter(m => m[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 3);
    months = top.map(([m]) => +m).sort((a, b) => a - b)
      .map(m => new Date(2024, m - 1, 1).toLocaleDateString(undefined, { month: 'short' })).join(', ');
  });
}

// ---------- setup ----------
async function findUser(login) {
  const user = (await api('/users/' + encodeURIComponent(login))).results[0];
  if (!user) throw Object.assign(new Error('Account not found.'), { status: 404 });
  return { login: user.login, id: user.id };
}

async function saveUser(user) {
  if (state.mode === 'account') return cloud.saveInat(user);
  // Guest marks are kept per username, so bring them along when linking or unlinking iNaturalist.
  const from = state.user?.login, to = user.login;
  if (state.user && from !== to && (!from || !to)) {
    const marks = { ...store.get('marks:' + from), ...store.get('marks:' + to) };
    if (!store.set('marks:' + to, marks)) throw new Error("Couldn't save. This browser's storage is full or turned off.");
    store.set('marks:' + from, null);
  }
  store.set('user', user);
}

const NO_INAT = { login: '', id: 0 }; // chose to play without iNaturalist; a null user hasn't chosen yet

function drawLink() {
  const { user } = state;
  say('user-status', user?.login ? `Using ${user.login}.`
    : 'Link the iNaturalist account you use in Seek and your sightings show up here. Without one, you mark finds yourself.');
  $('no-inat').hidden = !!user && !user.login;
  $('no-inat').textContent = user ? 'Unlink iNaturalist' : 'Continue without iNaturalist';
  $('confirmed-label').textContent = user?.login ? 'confirmed on iNaturalist' : 'confirmed';
}

// Switches what the left-hand screen shows. The device stays closed ("solo") until there's a dex to show.
let dexScroll = 0;
function show(screen) {
  const scroller = wide.matches ? $('screen') : document.scrollingElement;
  if (!$('dex').hidden && (screen === 'setup' || screen === 'board')) dexScroll = scroller.scrollTop;
  const playing = screen === 'dex' || screen === 'board' || (screen === 'setup' && !!state.user);
  $('welcome').hidden = screen !== 'welcome' && screen !== 'signin';
  $('choices').hidden = screen !== 'welcome';
  $('auth-form').hidden = $('auth-back').hidden = screen !== 'signin';
  $('setup').hidden = screen !== 'setup';
  $('cheat-form').hidden = !playing;
  $('photo-box').hidden = !playing || !state.user.login;
  $('board').hidden = screen !== 'board';
  $('board-box').hidden = !playing || !cloud.configured;
  $('close-setup').hidden = !playing || (screen !== 'setup' && screen !== 'board');
  $('dex').hidden = $('open-setup').hidden = screen !== 'dex';
  $('refresh').hidden = screen !== 'dex' || !state.user.login;
  $('title').textContent = { signin: 'Dex link', setup: playing ? 'Settings' : 'Setup', board: 'Leaderboard' }[screen] || 'IRL Dex';
  document.body.classList.toggle('solo', !playing);
  if (!playing && $('entry').open) $('entry').close();
  scroller.scrollTop = screen === 'dex' ? dexScroll : 0;
}

async function start() {
  keepAccount();
  drawAccount();
  drawLink();
  offerImport();
  drawRegion();
  toggleRegion(false);
  clearCheat();
  dexScroll = 0;
  show(state.user ? 'dex' : 'setup');
  if (!state.user) { $('username').value = store.get('user')?.login || ''; return; }
  loadTotal();
  loadTotal('animals');
  refreshNear();
  if (state.user.login && !state.user.id) { // saved by an earlier version
    try { state.user = await findUser(state.user.login); await saveUser(state.user); }
    catch (e) { return say('finds-status', e.message, true); }
  }
  const run = userRun + 1;
  state.findsReady = loadFinds();
  newList();
  await state.findsReady;
  if (run === userRun && state.list.rows.length) { redrawAll(); describeList(); loadMyPhotos(state.list.rows); }
}

let linkRun = 0;
$('user-form').onsubmit = async e => {
  e.preventDefault();
  const login = $('username').value.trim().replace(/^@/, '');
  if (!login) return;
  const run = ++linkRun;
  say('user-status', 'Looking up account…');
  try {
    const user = await findUser(login);
    if (run !== linkRun) return;
    await saveUser(user);
    if (run !== linkRun) return;
    state.user = user;
    start();
  } catch (err) {
    if (run === linkRun) say('user-status', [404, 422].includes(err.status) ? `No iNaturalist account called “${login}”. Check the spelling.` : err.message, true);
  }
};

$('no-inat').onclick = async () => {
  const run = ++linkRun;
  try {
    await saveUser(NO_INAT);
    if (run !== linkRun) return;
    state.user = NO_INAT;
    start();
  } catch (e) { if (run === linkRun) say('user-status', e.message, true); }
};

function setRegion(region) {
  state.region = region;
  store.set('region', region);
  $('place-results').replaceChildren();
  drawRegion();
  toggleRegion(false);
  if (state.user) newList();
}

function toggleRegion(open) {
  $('place-form').hidden = !open;
  $('open-region').setAttribute('aria-expanded', open);
  if (open) $('place').focus(); else $('place-results').replaceChildren();
}
$('open-region').onclick = () => toggleRegion($('place-form').hidden);

function drawRegion() {
  $('region-name').textContent = 'Region: ' + (state.region?.name || 'whole world');
  $('search').placeholder = state.region ? `Search these ${REGION_SIZE} species` : 'Search any species by name or number';
  say('place-status', `Your dex becomes the ${REGION_SIZE} most common species there. Pick a type to get the ${REGION_SIZE} most common of that type.`);
}

$('place-form').onsubmit = async e => {
  e.preventDefault();
  const q = $('place').value.trim();
  if (!q) return;
  say('place-status', 'Searching…');
  $('place-results').replaceChildren();
  try {
    const { results } = await api('/places/autocomplete', { q, per_page: 8 });
    const exact = place => fold(place.name) === fold(q);
    results.sort((a, b) => exact(b) - exact(a)); // so “California” comes before “Baja California”
    say('place-status', results.length ? 'Pick a region:' : `Nothing found for “${q}”. Try a nearby city or county.`);
    $('place-results').replaceChildren(...results.map(p => {
      const name = p.display_name || p.name;
      return el('button', { type: 'button', textContent: name, onclick: () => setRegion({ placeId: p.id, name }) });
    }));
  } catch (err) { say('place-status', err.message, true); }
};

$('near-me').onclick = async () => {
  say('place-status', 'Finding you…');
  const region = await locate().catch(() => null);
  if (!region) return say('place-status', "Couldn't get your location. Search for a place instead.", true);
  setRegion(region);
  setNear(region).catch(() => { /* the list itself shows what went wrong */ });
};
$('near-ask').onclick = async () => {
  $('near-ask').disabled = true;
  say('near-status', 'Finding you…');
  try {
    const region = await locate().catch(() => { throw new Error("Couldn't get your location. Check that your browser allows it for this site."); });
    await setNear(region);
    say('near-status', near ? '' : 'Nothing has been recorded within 50 km of you.');
  } catch (e) { say('near-status', e.message, true); }
  finally { $('near-ask').disabled = false; }
};
$('anywhere').onclick = () => setRegion(null);

// ---------- cheat mode ----------
let cheatRows = [], cheatRun = 0;
const beforeCheat = new Map(); // so undoing a cheat brings back a plain "found" mark

function clearCheat() {
  cheatRun++;
  cheatRows = [];
  beforeCheat.clear();
  $('cheat-search').value = '';
  say('cheat-status', '');
  drawCheat();
}

function cheatRow(species) {
  const status = statusOf(species.id);
  const cheated = isCheated(species.id);
  const set = kind => () => {
    const kindBefore = state.marks[species.id]?.kind;
    if (kind === 'cheat' && kindBefore) beforeCheat.set(species.id, kindBefore);
    try { setMark(species, kind); say('cheat-status', ''); }
    catch (e) { return say('cheat-status', e.message, true); }
    state.stale = true;
    drawScore();
    redrawCard(species);
    state.redrawEntry?.();
    drawCheat();
    $('cheat-results').querySelector(`[data-id="${species.id}"] button`)?.focus();
  };
  const row = el('div', { className: 'result' }, picture(species, photoFor(species), 'square'),
    el('span', {}, el('strong', { textContent: species.name }), el('small', { className: 'sci', textContent: species.sci })),
    status === 'confirmed' && !cheated ? el('span', { className: 'chip confirmed', textContent: 'Confirmed' })
      : cheated ? el('button', { type: 'button', className: 'btn', textContent: 'Undo', ariaLabel: 'Undo ' + species.name, onclick: set(beforeCheat.get(species.id) || null) })
      : el('button', { type: 'button', className: 'btn cheat', textContent: 'Confirm', ariaLabel: 'Confirm ' + species.name, onclick: set('cheat') }));
  row.dataset.id = species.id;
  return row;
}

function drawCheat() { $('cheat-results').replaceChildren(...cheatRows.map(cheatRow)); }

$('cheat-form').onsubmit = async e => {
  e.preventDefault();
  const q = $('cheat-search').value.trim();
  if (!q) return;
  const run = ++cheatRun;
  cheatRows = [];
  drawCheat();
  say('cheat-status', 'Searching…');
  try {
    await state.findsReady; // so the buttons match what's already confirmed
    const { results, total_results } = await api('/taxa', { q, rank: 'species,hybrid', is_active: true, per_page: 20 }); // finds can include hybrids
    if (run !== cheatRun) return;
    cheatRows = posted(results);
    say('cheat-status', !cheatRows.length ? `No species match “${q}”.`
      : total_results > results.length ? `Showing the first ${results.length} of ${total_results.toLocaleString()}. Type more of the name to narrow it down.` : '');
    drawCheat();
    await fillPhotos(cheatRows).catch(() => { /* type icons stand in */ });
    if (run === cheatRun) drawCheat();
  } catch (err) { if (run === cheatRun) say('cheat-status', err.message, true); }
};

// ---------- leaderboard ----------
let boardRun = 0, scoreTimer = 0;
let boardKind = store.get('boardKind') === 'animals' ? 'animals' : 'all';
const BOARDS = {
  all: { score: 'score', found: 'found', confirmed: 'confirmed' },
  animals: { score: 'animalScore', found: 'animalsFound', confirmed: 'animalsConfirmed' },
};

// What the leaderboard ranks: Research Grade species, then all finds. Cheats don't count.
function myScores() {
  const real = foundIds().filter(id => isPosted(id) || state.marks[id]?.kind !== 'cheat');
  const scores = {};
  for (const [kind, ids] of [['all', real], ['animals', real.filter(isAnimal)]]) {
    const confirmed = ids.filter(id => state.research.has(id)).length, keys = BOARDS[kind];
    Object.assign(scores, { [keys.found]: ids.length, [keys.confirmed]: confirmed, [keys.score]: confirmed * 1e7 + ids.length });
  }
  return scores;
}

function queueScore() {
  clearTimeout(scoreTimer);
  if (state.board) scoreTimer = setTimeout(publishScore, 2000); // several marks in a row make one update
}

async function publishScore() {
  clearTimeout(scoreTimer);
  if (!state.board || !connected || !state.findsLoaded) return;
  const scores = myScores(), entry = { ...state.board, ...scores };
  if (Object.keys(scores).every(key => scores[key] === state.board[key])) return;
  const run = boardRun;
  try {
    const stillPublic = await cloud.updateEntry(entry);
    if (run !== boardRun) return;
    state.board = stillPublic ? entry : null;
    keepAccount();
    drawBoardBox();
  } catch (e) { if (run === boardRun) say('board-status', "Your ranking didn't update. " + e.message, true); }
}

async function loadEntry() {
  const run = boardRun;
  try {
    const entry = await cloud.myEntry();
    if (run !== boardRun) return;
    state.board = entry;
    keepAccount();
    drawBoardBox();
    queueScore();
  } catch (e) { if (run === boardRun) say('board-status', e.message, true); }
}

function drawBoardBox() {
  const signedIn = state.mode === 'account';
  $('board-fields').hidden = !signedIn;
  $('board-hint').textContent = signedIn
    ? 'When this is on, anyone can see your name, how many species you’ve found and how many are confirmed. Cheats don’t count.'
    : 'Sign in or create an account to put yourself on the leaderboard.';
  $('board-public').checked = !!state.board;
  if (document.activeElement !== $('board-name')) $('board-name').value = state.board?.name || $('board-name').value || state.user?.login?.slice(0, 30) || '';
}

async function saveEntry(on) {
  const name = $('board-name').value.trim();
  if (on && !name) {
    say('board-status', 'Enter a name for others to see first.', true);
    drawBoardBox();
    return $('board-name').focus();
  }
  const run = ++boardRun;
  clearTimeout(scoreTimer);
  $('board-public').disabled = true;
  say('board-status', 'Saving…');
  try {
    if (on) {
      await state.findsReady;
      if (!state.findsLoaded) throw new Error('Your finds haven’t loaded, so there’s no score to share yet. Try again in a moment.');
    }
    if (run !== boardRun) return;
    const entry = on ? { name, ...myScores() } : null;
    await (on ? cloud.saveEntry(entry) : cloud.removeEntry());
    if (run !== boardRun) return;
    state.board = entry;
    keepAccount();
    say('board-status', on ? `You’re on the leaderboard as ${name}.` : 'You’re off the leaderboard.');
  } catch (e) { if (run === boardRun) say('board-status', e.message, true); }
  finally {
    $('board-public').disabled = false;
    if (run === boardRun) drawBoardBox();
  }
}

let leadersRun = 0;
const leaders = {}; // kind -> result, kept while the leaderboard is open
async function drawLeaders() {
  const run = ++leadersRun, kind = boardKind, keys = BOARDS[kind];
  for (const b of $('board-tabs').children) b.setAttribute('aria-pressed', b.dataset.kind === kind);
  const draw = ({ top, above, total, scores }) => {
    const row = (entry, i) => {
      const rank = top.findIndex(e => e[keys.score] === entry[keys.score]) + 1; // equal scores share a rank
      const me = !!state.uid && entry.uid === state.uid;
      return el('li', { className: me ? 'me' : '' },
        el('span', { className: 'rank', textContent: '#' + rank }),
        el('span', { className: 'who' }, el('strong', { textContent: entry.name }), me ? el('small', { textContent: 'You' }) : null),
        el('span', { className: 'count good' }, el('strong', { textContent: entry[keys.confirmed].toLocaleString() }), el('small', { textContent: 'confirmed' })),
        el('span', { className: 'count' }, el('strong', { textContent: entry[keys.found].toLocaleString() }), el('small', { textContent: 'found' })));
    };
    $('ranks').replaceChildren(...top.map(row));
    const isPublic = !!state.board;
    $('my-rank').textContent = above == null ? '–' : '#' + (above + 1).toLocaleString();
    $('my-rank-note').textContent = above == null ? 'Your finds didn’t load, so your rank isn’t known.'
      : isPublic ? `Your rank out of ${total.toLocaleString()}`
      : `Where you’d rank out of ${(total + 1).toLocaleString()}. Only you can see this.`;
    $('my-score').textContent = scores ? `${scores[keys.confirmed].toLocaleString()} confirmed, ${scores[keys.found].toLocaleString()} found` : '';
    $('board-join').hidden = isPublic;
    $('my-place').hidden = false;
    say('ranks-status', top.length ? '' : 'Nobody is on the leaderboard yet.');
  };
  if (leaders[kind]) return draw(leaders[kind]);
  $('ranks').replaceChildren();
  $('my-place').hidden = true;
  say('ranks-status', 'Loading the leaderboard…');
  try {
    await state.findsReady;
    if (connected) await loadEntry(); // it may have been turned off on another device
    await publishScore();
    const scores = state.findsLoaded ? myScores() : null;
    const result = { scores, ...await cloud.leaders(keys.score, scores?.[keys.score]) };
    if (run !== leadersRun) return;
    leaders[kind] = result;
    draw(result);
  } catch (e) { if (run === leadersRun) say('ranks-status', e.message, true); }
}

$('open-board').hidden = !cloud.configured;
$('open-board').onclick = () => {
  for (const kind in leaders) delete leaders[kind];
  show('board');
  drawLeaders();
};
$('board-tabs').onclick = e => {
  if (!e.target.dataset.kind) return;
  boardKind = e.target.dataset.kind;
  store.set('boardKind', boardKind);
  drawLeaders();
};
$('board-join').onclick = () => { $('open-setup').click(); $('board-box').scrollIntoView({ block: 'center' }); };
$('board-public').onchange = e => saveEntry(e.target.checked);
$('board-name').onchange = () => { if (state.board && $('board-name').value.trim() !== state.board.name) saveEntry(true); };
$('board-box').onsubmit = e => e.preventDefault();

// ---------- guest or account ----------
// This browser's copy of the signed-in account, so a reload can open the dex without waiting for Firebase.
let connected = false; // listening for the account's marks
function keepAccount() {
  if (state.mode !== 'account') return;
  const { uid, email, user, marks, board } = state;
  store.set('account', { uid, email, user, marks, board });
}

function showWelcome(signingIn = false) {
  session++; userRun++; listRun++; linkRun++;
  cloud.close();
  Object.assign(state, { mode: null, uid: '', email: '', user: null, finds: new Map(), known: new Set(), research: new Set(), animals: new Set(), board: null, marks: {}, fresh: new Set(), findsLoaded: false, list: null });
  store.set('mode', null);
  store.set('account', null);
  connected = false;
  boardRun++;
  say('board-status', '');
  $('board-name').value = '';
  $('grid').replaceChildren();
  $('lens').classList.remove('busy');
  say('save-status', '');
  show(signingIn ? 'signin' : 'welcome');
}

function playAsGuest() {
  session++; linkRun++;
  state.mode = 'guest';
  store.set('mode', 'guest');
  state.user = store.get('user');
  start();
}

function busyAuth(busy) {
  for (const b of $('auth-form').querySelectorAll('button')) b.disabled = busy;
}

// Runs one sign-in step, then opens the account if that step produced a user.
async function authStep(message, step) {
  const run = session;
  say('auth-status', message);
  busyAuth(true);
  try {
    await cloud.init();
    const user = await step();
    if (run !== session) return;
    if (!user) return say('auth-status', '');
    say('auth-status', 'Loading your account…');
    const { inat, marks } = await cloud.open(receiveMarks, e => say('save-status', e.message, true));
    if (run !== session) return cloud.close();
    session++;
    connected = true;
    $('password').value = '';
    Object.assign(state, { mode: 'account', uid: user.uid, email: user.email || '', user: inat, marks, board: null });
    store.set('mode', 'account');
    start();
    loadEntry();
  } catch (e) {
    if (run === session) say('auth-status', e.message, true);
  } finally { busyAuth(false); $('auth-form').classList.remove('connecting'); }
}

let watching = false;
function watchSignOut() {
  if (!watching) { watching = true; cloud.onSignedOut(() => { if (state.mode === 'account') showWelcome(); }); }
}

async function openAuth() {
  showWelcome(true);
  $('auth-form').classList.add('connecting'); // someone may still be signed in, so don't ask yet
  await authStep('Connecting…', () => { watchSignOut(); return cloud.init(); });
}

// Opens the dex from this browser's copy of the account, then catches up with Firebase.
function resumeAccount(saved) {
  session++;
  Object.assign(state, { mode: 'account', uid: saved.uid, email: saved.email, user: saved.user, marks: saved.marks, board: saved.board || null });
  start();
  connect();
}

async function connect() {
  const run = session, link = linkRun;
  try {
    const user = await cloud.init();
    if (run !== session) return;
    if (user?.uid !== state.uid) {
      showWelcome(true);
      return say('auth-status', 'You’ve been signed out. Sign in again to see your dex.');
    }
    watchSignOut();
    const { inat, marks } = await cloud.open(receiveMarks, e => say('save-status', e.message, true));
    if (run !== session) return cloud.close();
    connected = true;
    say('save-status', '');
    const kinds = all => JSON.stringify(Object.entries(all).map(([id, m]) => [id, m.kind]).sort());
    const changed = kinds(marks) !== kinds(state.marks);
    receiveMarks(marks);
    loadEntry();
    if (link === linkRun && inat?.login !== state.user?.login) { state.user = inat; start(); } // changed on another device
    else {
      offerImport();
      if (changed && state.list && FOUND_VIEWS.includes(state.view)) newList();
    }
  } catch (e) {
    if (run !== session) return;
    say('save-status', 'Showing the copy of your dex saved in this browser. ' + e.message, true);
    addEventListener('online', () => { if (run === session && !connected) connect(); }, { once: true });
  }
}

function drawAccount() {
  const signedIn = state.mode === 'account';
  say('account-status', signedIn ? `Signed in as ${state.email}. Your marks are saved to your account.`
    : 'Playing as a guest. Your marks are saved only in this browser.');
  $('go-sign-in').hidden = signedIn || !cloud.configured;
  $('sign-out').hidden = $('delete-account').hidden = !signedIn;
  $('delete-confirm').hidden = true;
  drawBoardBox();
}

// Guest marks the account hasn't been offered yet: those made without iNaturalist, plus those for the
// account's iNaturalist user (or the guest's, if the account has none).
function guestMarks() {
  if (state.mode !== 'account' || !state.user) return {};
  const offered = new Set(store.get('offered:' + state.uid));
  const login = state.user.login || store.get('user')?.login || '';
  const marks = { ...store.get('marks:'), ...store.get('marks:' + login) };
  return Object.fromEntries(Object.entries(marks).filter(([id]) => !state.marks[id] && !offered.has(id)));
}

function offerImport() {
  const count = Object.keys(guestMarks()).length;
  $('import').hidden = !count;
  $('import-text').textContent = `You marked ${count.toLocaleString()} species as a guest in this browser. Add ${count === 1 ? 'it' : 'them'} to your account?`;
}

function finishImport(marks) {
  store.set('offered:' + state.uid, [...(store.get('offered:' + state.uid) || []), ...Object.keys(marks)]);
  $('import').hidden = true;
}

$('import-yes').onclick = async () => {
  const marks = guestMarks(), run = session;
  $('import-yes').disabled = true;
  try { await cloud.addMarks(marks); if (run === session) finishImport(marks); }
  catch (e) { if (run === session) say('save-status', "Those marks weren't added. " + e.message, true); }
  finally { $('import-yes').disabled = false; }
};
$('import-no').onclick = () => finishImport(guestMarks());

$('play-guest').onclick = playAsGuest;
$('play-account').onclick = $('go-sign-in').onclick = openAuth;
$('auth-back').onclick = () => showWelcome();
$('auth-form').onsubmit = e => {
  e.preventDefault();
  const creating = e.submitter?.value === 'signUp';
  const email = $('email').value.trim(), password = $('password').value;
  authStep(creating ? 'Creating your account…' : 'Signing in…', () => creating ? cloud.signUp(email, password) : cloud.signIn(email, password));
};
$('google').onclick = () => authStep('Waiting for Google…', cloud.google);
$('forgot').onclick = async () => {
  try {
    await cloud.init();
    await cloud.resetPassword($('email').value.trim());
    say('auth-status', 'If there’s an account with that email, a reset link is on its way.');
  } catch (e) { say('auth-status', e.message, true); }
};
$('sign-out').onclick = async () => {
  store.set('opening', null);
  try { await cloud.signOut(); showWelcome(); } catch (e) { say('account-status', e.message, true); }
};
$('delete-account').onclick = () => { $('delete-confirm').hidden = false; $('delete-no').focus(); };
$('delete-no').onclick = () => { $('delete-confirm').hidden = true; };
$('delete-yes').onclick = async () => {
  $('delete-yes').disabled = true;
  say('account-status', 'Deleting your account…');
  store.set('opening', null);
  try { await cloud.deleteAccount(); showWelcome(); }
  catch (e) { say('account-status', e.message, true); }
  finally { $('delete-yes').disabled = false; }
};
if (!cloud.configured) { $('play-account').disabled = true; $('account-note').textContent = 'Accounts aren’t set up yet.'; }
$('google').hidden = location.protocol === 'file:'; // Google sign-in needs a real web address

$('my-photos').checked = state.myPhotos;
$('my-photos').onchange = e => {
  state.myPhotos = e.target.checked;
  store.set('myPhotos', state.myPhotos);
  redrawAll();
  drawCheat();
  state.redrawEntry?.();
  loadMyPhotos(state.list.rows);
};

$('open-setup').onclick = () => {
  $('username').value = state.user.login;
  drawLink();
  show('setup');
};
$('close-setup').onclick = () => {
  if (state.stale) dexScroll = 0;
  show('dex');
  if (state.stale) newList();
};
$('refresh').onclick = start;
$('more').onclick = loadMore;
$('tabs').onclick = e => {
  if (!e.target.dataset.view) return;
  state.view = e.target.dataset.view;
  newList();
};
$('type').append(el('option', { value: '', textContent: 'Type: All' }),
  ...Object.entries(TYPES).map(([value, [name]]) => el('option', { value, textContent: name })));
$('type').onchange = e => { state.type = e.target.value; newList(); };
function drawFlip() {
  const { sort, flip } = state;
  $('flip').classList.toggle('down', flip);
  $('flip').title = ORDERS[sort][+flip][0].toUpperCase() + ORDERS[sort][+flip].slice(1);
  $('flip').setAttribute('aria-label', `Order: ${ORDERS[sort][+flip]}. Change to ${ORDERS[sort][+!flip]}`);
}
drawFlip();
$('sort').onchange = e => { state.sort = e.target.value; drawFlip(); newList(); };
$('flip').onclick = () => { state.flip = !state.flip; drawFlip(); newList(); };
$('search-form').onsubmit = e => { e.preventDefault(); state.q = $('search').value.trim(); newList(); };
$('search').oninput = e => { if (!e.target.value && state.q) { state.q = ''; newList(); } };

// People who used the app before accounts existed were guests.
const lastMode = store.get('mode') || (store.get('user') ? 'guest' : null);
const lastAccount = store.get('account');
if (lastMode === 'account' && cloud.configured) { if (lastAccount?.uid) resumeAccount(lastAccount); else openAuth(); }
else if (lastMode === 'guest') playAsGuest();
else showWelcome();
