'use strict';

const API = 'https://api.inaturalist.org/v1';
const PAGE = 100;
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
const typeOf = s => TYPES[s.type] || ['Unknown type', '❔'];

const $ = id => document.getElementById(id);
const store = {
  get(key) { try { return JSON.parse(localStorage.getItem('dex:' + key)); } catch { return null; } },
  set(key, value) { try { localStorage.setItem('dex:' + key, JSON.stringify(value)); return true; } catch { return false; } },
};

const state = {
  mode: null,         // 'guest' or 'account', once chosen
  uid: '', email: '', user: null, region: store.get('region'), cheat: !!store.get('cheat'),
  finds: new Map(),   // on iNaturalist: id -> { species, confirmed }
  marks: {},          // made here: id -> { kind: 'found' | 'cheat', date, species }
  fresh: new Set(), findsLoaded: false, redrawEntry: null, openId: null, findsReady: Promise.resolve(),
  view: 'all', type: '', sort: 'seen', q: '',
  list: null,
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
    res = await fetch(`${API}${path}?${query}`).catch(() => null);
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
async function fillPhotos(species) {
  const bare = species.filter(s => s.swap);
  for (let i = 0; i < bare.length; i += 30) { // the API takes 30 ids at a time
    const { results } = await api('/taxa/' + bare.slice(i, i + 30).map(s => s.id).join(','));
    for (const taxon of results) {
      const match = bare.find(s => s.id === taxon.id);
      if (!match) continue;
      match.swap = false;
      match.photo = openPhoto(taxon.taxon_photos?.map(p => p.photo).find(p => p.license_code));
    }
  }
}

// Lets "kakapo" match "Kākāpō".
const fold = text => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const regionParams = r => r.placeId ? { place_id: r.placeId } : { lat: r.lat, lng: r.lng, radius: r.radius };

// ---------- status ----------
// iNaturalist confirmation wins, then a cheat, then anything found but unproven.
function statusOf(id) {
  if (state.finds.get(id)?.confirmed) return 'confirmed';
  if (state.marks[id]?.kind === 'cheat') return 'confirmed';
  return state.finds.has(id) || state.marks[id] ? 'unconfirmed' : 'missing';
}

function foundSpecies(status) {
  const all = new Map(Object.values(state.marks).map(m => [m.species.id, m.species]));
  for (const [id, f] of state.finds) all.set(id, f.species);
  return [...all.values()].filter(s => statusOf(s.id) === status);
}

function setMark(species, kind) {
  const next = { ...state.marks };
  const mark = kind ? { kind, date: new Date().toLocaleDateString('en-CA'), species } : null;
  if (mark) next[species.id] = mark; else delete next[species.id];
  if (state.mode === 'account') {
    // If the save is refused, Firestore sends the old marks back through receiveMarks.
    say('save-status', '');
    cloud.saveMark(species.id, mark).catch(e => say('save-status', "That mark didn't save. " + e.message, true));
  } else if (!store.set('marks:' + state.user.login, next)) throw new Error("Couldn't save. This browser's storage is full or turned off.");
  state.marks = next;
}

// Account marks arriving from Firestore: this device's own changes, or another's.
function receiveMarks(marks, saving) {
  const old = state.marks;
  const changed = [...new Set([...Object.keys(old), ...Object.keys(marks)])].filter(id => old[id]?.kind !== marks[id]?.kind);
  state.marks = marks;
  if (saving) say('save-status', 'Saving to your account…');
  else if (!$('save-status').classList.contains('error')) say('save-status', '');
  if (!changed.length) return;
  drawScore();
  for (const id of changed) redrawCard((marks[id] || old[id]).species);
  state.redrawEntry?.();
}

// ---------- loading finds ----------
async function allFinds(params, run, progress) {
  const get = page => api('/observations/species_counts', { user_login: state.user.login, hrank: 'species', per_page: 500, page, ...params });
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

async function loadFinds() {
  const run = ++userRun;
  const { login } = state.user;
  state.finds = new Map(); state.fresh = new Set();
  state.findsLoaded = false;
  if (state.mode === 'guest') state.marks = store.get('marks:' + login) || {};
  $('trainer-name').textContent = login;
  $('confirmed-count').textContent = $('unconfirmed-count').textContent = '…';
  say('finds-status', 'Loading your finds…');
  $('lens').classList.add('busy');
  $('refresh').disabled = true;
  let loaded = 0, expected = 0;
  const progress = (more, total) => {
    loaded += more; expected += total;
    if (run === userRun) say('finds-status', `Loading your finds… ${loaded.toLocaleString()} of ${expected.toLocaleString()}`);
  };
  try {
    const [confirmed, other] = await Promise.all([
      allFinds({ quality_grade: 'research' }, run, progress), allFinds({ quality_grade: 'needs_id,casual' }, run, progress)]);
    if (run !== userRun) return;
    for (const species of other) state.finds.set(species.id, { species, confirmed: false });
    for (const species of confirmed) state.finds.set(species.id, { species, confirmed: true });
    const before = store.get('posted:' + login);
    if (before) { const old = new Set(before); state.fresh = new Set([...state.finds.keys()].filter(id => !old.has(id))); }
    store.set('posted:' + login, [...state.finds.keys()]);
    say('finds-status', state.fresh.size ? `${state.fresh.size.toLocaleString()} new since your last visit!` : '');
    state.findsLoaded = true;
    drawScore();
  } catch (e) {
    if (run !== userRun) return;
    $('confirmed-count').textContent = $('unconfirmed-count').textContent = '–';
    say('finds-status', "Your iNaturalist finds didn't load. " + e.message, true);
  } finally {
    if (run === userRun) { $('lens').classList.remove('busy'); $('refresh').disabled = false; }
  }
}

function drawScore() {
  if (!state.findsLoaded) return;
  $('confirmed-count').textContent = foundSpecies('confirmed').length.toLocaleString();
  $('unconfirmed-count').textContent = foundSpecies('unconfirmed').length.toLocaleString();
}

async function loadTotal() {
  const show = n => { $('dex-total').textContent = n.toLocaleString(); };
  const saved = store.get('total');
  if (saved) show(saved);
  try {
    const { total_results } = await api('/taxa', { rank: 'species', is_active: true, per_page: 1 });
    store.set('total', total_results);
    show(total_results);
  } catch { /* the last known total stays */ }
}

// ---------- listing species ----------
// Each source returns the next batch: { species, total, done }.
function makeSource() {
  const { view, type, sort, q, region, user } = state;
  const taxonFilter = type ? { taxon_id: TYPES[type][2] } : {};
  const taxa = { rank: 'species', is_active: true, per_page: PAGE, ...taxonFilter };

  if (view === 'confirmed' || view === 'unconfirmed') {
    let from = 0, rows;
    return async () => {
      await state.findsReady;
      const text = fold(q);
      rows ??= foundSpecies(view)
        .filter(s => (!type || s.type === type) && (!q || String(s.id) === q || fold(`${s.name} ${s.sci}`).includes(text)))
        .sort(sort === 'number' ? (a, b) => a.id - b.id : (a, b) => b.seen - a.seen);
      const species = rows.slice(from, from += PAGE);
      return { species, total: rows.length, done: from >= rows.length };
    };
  }

  if (/^\d+$/.test(q)) return async () => {
    try {
      const { results } = await api('/taxa/' + q);
      const species = results.filter(t => t.rank === 'species').map(slim);
      return { species, total: species.length, done: true };
    } catch (e) {
      if ([404, 422].includes(e.status)) return { species: [], total: 0, done: true };
      throw e;
    }
  };

  let page = 0, cursor = 0, total = null;
  const inRegion = params => api('/observations/species_counts', {
    ...regionParams(region), quality_grade: 'research', hrank: 'species', per_page: PAGE, ...params });

  if (q) return async () => {
    const data = await api('/taxa', { ...taxa, q, page: page + 1 });
    let local = null;
    if (region && data.results.length) local = await inRegion({ taxon_id: data.results.map(t => t.id).join(',') });
    page++;
    const done = !data.results.length || page * PAGE >= data.total_results || page >= MAX_PAGE;
    if (!local) return { species: data.results.map(slim), total: region ? null : data.total_results, done };
    return { species: local.results.map(r => slim(r.taxon)), total: null, done };
  };

  if (region) return async () => {
    const data = await inRegion({ ...taxonFilter, page: page + 1, ...(view === 'missing' && { unobserved_by_user_id: user.id }) });
    page++;
    return { species: data.results.map(r => slim(r.taxon)), total: data.total_results, done: !data.results.length || page * PAGE >= data.total_results };
  };

  if (sort === 'number') return async () => {
    const data = await api('/taxa', { ...taxa, order_by: 'id', order: 'asc', id_above: cursor });
    total ??= data.total_results; // later totals only count what's left
    cursor = data.results.at(-1)?.id;
    return { species: data.results.map(slim), total, done: data.results.length < PAGE };
  };

  return async () => {
    const data = await api('/taxa', { ...taxa, order_by: 'observations_count', order: 'desc', page: page + 1 });
    page++;
    const end = !data.results.length || page * PAGE >= data.total_results;
    return { species: data.results.map(slim), total: data.total_results, done: end || page >= MAX_PAGE, capped: !end && page >= MAX_PAGE };
  };
}

function newList() {
  state.list = { next: makeSource(), rows: [], total: null, done: false, capped: false, q: state.q, view: state.view };
  $('grid').replaceChildren();
  $('more').hidden = true;
  for (const b of $('tabs').children) b.setAttribute('aria-pressed', b.dataset.view === state.view);
  const foundView = state.view === 'confirmed' || state.view === 'unconfirmed';
  // Region and name searches come back in iNaturalist's own order.
  $('sort').disabled = !foundView && !!(state.region || state.q);
  return loadMore();
}

const visible = (list, rows) => list.view === 'missing' ? rows.filter(s => statusOf(s.id) === 'missing') : rows;

async function loadMore() {
  const run = ++listRun;
  const { list } = state;
  $('more').disabled = true;
  say('status', 'Loading species…');
  const added = [];
  try {
    if (list.view === 'missing') await state.findsReady;
    // Skip past batches where everything is already found, within reason.
    for (let tries = 0; tries < 5 && !list.done && visible(list, added).length < PAGE / 4; tries++) {
      const batch = await list.next();
      if (run !== listRun) return;
      Object.assign(list, { total: batch.total, done: batch.done, capped: !!batch.capped });
      added.push(...batch.species);
      list.rows.push(...batch.species);
    }
  } catch (e) {
    if (run !== listRun) return;
    $('grid').append(...visible(list, added).map(card));
    $('more').hidden = list.done;
    $('more').disabled = false;
    return say('status', e.message, true);
  }
  $('grid').append(...visible(list, added).map(card));
  $('more').hidden = list.done;
  $('more').disabled = false;
  describeList();
  const bare = added.filter(s => s.swap);
  try { await fillPhotos(bare); } catch { return; /* type icons stand in */ }
  for (const species of bare) if (species.photo) redrawCard(species);
}

function describeList() {
  const { list, region } = state;
  const shown = $('grid').childElementCount;
  const foundView = list.view === 'confirmed' || list.view === 'unconfirmed';
  const where = !region ? '' : foundView ? ' from anywhere in the world' : ` recorded in: ${region.name}`;
  if (!shown) {
    return say('status', !list.done ? "Everything so far is already found. Press “Show more” to keep looking."
      : list.q ? `No species here match “${list.q}”.`
      : list.view === 'confirmed' ? 'Nothing confirmed yet.'
      : list.view === 'unconfirmed' ? 'Nothing waiting for confirmation.'
      : list.view === 'missing' ? 'Nothing missing here. You found them all!'
      : 'No species here.');
  }
  const total = list.total != null && list.view !== 'missing' ? ` of ${list.total.toLocaleString()}` : '';
  say('status', `Showing ${shown.toLocaleString()}${total} species${where}.` +
    (list.capped ? ' iNaturalist stops this list at 10,000. Pick a type, search, or sort by number to reach the rest.' : ''));
}

// ---------- cards ----------
const number = species => 'No. ' + species.id;

function picture(species, photo = species.photo) {
  const box = el('span', { className: 'pic' });
  const glyph = () => el('span', { className: 'glyph', textContent: typeOf(species)[1] });
  if (photo?.url) {
    const img = el('img', { alt: '', loading: 'lazy', src: photo.url });
    img.onerror = () => img.replaceWith(glyph());
    box.append(img);
  } else box.append(glyph());
  return box;
}

function card(species) {
  const status = statusOf(species.id);
  const missing = status === 'missing';
  const named = !missing || !!state.list.q; // searching for a name already gives it away
  const isNew = state.fresh.has(species.id);
  const classes = ['card', missing && 'locked', status === 'unconfirmed' && 'unconfirmed', isNew && 'fresh', state.openId === species.id && 'selected'];
  const node = el('button', { type: 'button', className: classes.filter(Boolean).join(' ') },
    picture(species),
    el('span', { className: 'card-text' },
      el('span', { className: 'num', textContent: number(species) }),
      el('span', { className: 'card-name', textContent: named ? species.name : '???' })),
    el('span', { className: 'badges' },
      isNew ? el('span', { className: 'badge new', textContent: 'New' }) : null,
      status === 'unconfirmed' ? el('span', { className: 'badge', textContent: 'Unconfirmed' }) : null));
  node.dataset.id = species.id;
  node.onclick = () => openEntry(species, named);
  return node;
}

function redrawCard(species) {
  const old = $('grid').querySelector(`[data-id="${species.id}"]`);
  if (!old) return;
  const focused = old === document.activeElement;
  const fresh = card(species);
  old.replaceWith(fresh);
  if (focused) fresh.focus();
}

function redrawAll() {
  $('grid').replaceChildren(...visible(state.list, state.list.rows).map(card));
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

function openEntry(species, named) {
  const run = ++entryRun;
  const dialog = $('entry');
  const { region } = state;
  const posted = state.finds.has(species.id);
  let revealed = named, info = null, sightings = null, months = null, problem = '';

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
    const onSite = state.finds.get(species.id);
    const marked = state.marks[species.id];
    const cheated = status === 'confirmed' && !onSite?.confirmed;
    const mine = sightings?.results[0];
    const own = mine?.photos[0];
    const photo = own ? { url: own.url.replace('square', 'medium'), credit: own.attribution }
      : species.photo || openPhoto(info?.taxon_photos?.map(p => p.photo).find(p => p.license_code));

    const facts = el('dl', { className: 'facts' });
    const fact = (k, v, wide) => facts.append(el('div', { className: wide ? 'wide' : '' }, el('dt', { textContent: k }), el('dd', { textContent: v })));
    if (mine) {
      fact('First found', formatDate(mine.observed_on));
      fact('Times posted', sightings.total_results.toLocaleString());
      if (mine.place_guess) fact('Where', mine.place_guess, true);
    }
    if (marked && !onSite?.confirmed) fact('Marked', formatDate(marked.date));
    fact('Sightings worldwide', species.seen ? species.seen.toLocaleString() : 'None yet');
    if (months) fact('Best months here', months);

    const actions = [];
    if (!revealed) actions.push(button('Reveal what this is', 'visibility', () => { revealed = true; draw(); }));
    if (status === 'missing') actions.push(button('Mark as found (not confirmed)', 'add_a_photo', mark('found'), 'yellow'));
    if (state.cheat && status !== 'confirmed') actions.push(button('Cheat: mark as confirmed', 'terminal', mark('cheat'), 'cheat'));
    if (marked && !onSite?.confirmed) actions.push(button('Remove my mark', 'undo', mark(null)));

    const statusChip = status === 'missing' ? ['help', 'Not found yet']
      : cheated ? ['terminal', 'Confirmed by cheat'] : status === 'confirmed' ? ['check_circle', 'Confirmed']
      : ['help', onSite ? 'Posted, not confirmed yet' : 'Found, not confirmed'];
    const summary = plainText(info?.wikipedia_summary);
    const hadFocus = $('entry-screen').contains(document.activeElement);

    $('entry-title').textContent = status === 'missing' ? 'No signal' : 'Scan match';
    dialog.className = revealed ? '' : 'locked';
    $('entry-screen').replaceChildren(
      el('div', { className: 'top' },
        el('div', { className: 'finder' },
          el('div', { className: 'split' }, el('span', { className: 'tag', textContent: revealed ? 'Target locked' : 'Signal unknown' })),
          el('div', { className: 'frame' }, picture(species, photo))),
        el('div', { className: 'identity' },
          el('span', { className: 'num', textContent: number(species) }),
          el('h2', { id: 'entry-name', textContent: revealed ? species.name : '???' }),
          el('p', { className: 'sci', textContent: revealed ? species.sci : 'Unidentified species' }),
          el('div', { className: 'chips' },
            el('span', { className: 'chip', textContent: `${typeOf(species)[1]} ${typeOf(species)[0]}` }),
            el('span', { className: 'chip' }, icon('stars'), rarity(species)),
            species.extinct ? el('span', { className: 'chip', textContent: 'Extinct' }) : null,
            el('span', { className: 'chip ' + status }, icon(statusChip[0]), el('span', { textContent: statusChip[1] }))))),
      ...[
        problem ? el('p', { className: 'hint error', textContent: problem }) : null,
        actions.length ? el('div', { className: 'actions' }, ...actions) : null,
        el('div', { className: 'panel' }, el('div', { className: 'panel-title' }, 'Field telemetry', icon('analytics')), facts),
        revealed ? el('div', { className: 'notes' }, el('h3', { className: 'tag', textContent: 'Field notes' }),
          el('p', { textContent: summary || (info ? 'No entry text for this species yet.' : problem ? '' : 'Loading entry…') })) : null,
        revealed ? el('a', { className: 'btn blue', href: `https://www.inaturalist.org/taxa/${species.id}`, target: '_blank', rel: 'noopener' }, 'View on iNaturalist', icon('open_in_new')) : null,
        revealed && photo?.credit ? el('p', { className: 'credit', textContent: 'Photo: ' + photo.credit }) : null,
        revealed && summary ? el('p', { className: 'credit', textContent: 'Entry text: Wikipedia, CC BY-SA' }) : null,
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
  if (state.mode === 'account') await cloud.saveInat(user); else store.set('user', user);
}

// Switches what the left-hand screen shows. The device stays closed ("solo") until there's a dex to show.
let dexScroll = 0;
function show(screen) {
  const scroller = wide.matches ? $('screen') : document.scrollingElement;
  if (!$('dex').hidden && screen === 'setup') dexScroll = scroller.scrollTop;
  const playing = screen === 'dex' || (screen === 'setup' && !!state.user);
  $('welcome').hidden = screen !== 'welcome' && screen !== 'signin';
  $('choices').hidden = screen !== 'welcome';
  $('auth-form').hidden = $('auth-back').hidden = screen !== 'signin';
  $('setup').hidden = screen !== 'setup';
  $('close-setup').hidden = screen !== 'setup' || !playing;
  $('dex').hidden = $('open-setup').hidden = $('refresh').hidden = screen !== 'dex';
  $('title').textContent = { signin: 'Dex link', setup: playing ? 'Settings' : 'Setup' }[screen] || 'IRL Dex';
  document.body.classList.toggle('solo', !playing);
  if (!playing && $('entry').open) $('entry').close();
  scroller.scrollTop = screen === 'dex' ? dexScroll : 0;
}

async function start() {
  drawAccount();
  offerImport();
  drawRegion();
  dexScroll = 0;
  show(state.user ? 'dex' : 'setup');
  if (!state.user) { $('username').value = store.get('user')?.login || ''; return; }
  loadTotal();
  if (!state.user.id) { // saved by an earlier version
    try { state.user = await findUser(state.user.login); await saveUser(state.user); }
    catch (e) { return say('finds-status', e.message, true); }
  }
  const run = userRun + 1;
  state.findsReady = loadFinds();
  newList();
  await state.findsReady;
  if (run === userRun && state.list.rows.length) { redrawAll(); describeList(); }
}

$('user-form').onsubmit = async e => {
  e.preventDefault();
  const login = $('username').value.trim().replace(/^@/, '');
  if (!login) return;
  const run = session;
  say('user-status', 'Looking up account…');
  try {
    const user = await findUser(login);
    if (run !== session) return;
    await saveUser(user);
    if (run !== session) return;
    state.user = user;
    say('user-status', `Using ${state.user.login}.`);
    start();
  } catch (err) {
    if (run === session) say('user-status', [404, 422].includes(err.status) ? `No iNaturalist account called “${login}”. Check the spelling.` : err.message, true);
  }
};

function setRegion(region) {
  state.region = region;
  store.set('region', region);
  $('place-results').replaceChildren();
  drawRegion();
  if (state.user) { dexScroll = 0; show('dex'); newList(); }
}

function drawRegion() {
  say('place-status', state.region ? `Listing species recorded in: ${state.region.name}.` : 'Listing the whole world. Pick a region to list only species recorded there.');
}

$('place-form').onsubmit = async e => {
  e.preventDefault();
  const q = $('place').value.trim();
  if (!q) return;
  say('place-status', 'Searching…');
  $('place-results').replaceChildren();
  try {
    const { results } = await api('/places/autocomplete', { q, per_page: 8 });
    say('place-status', results.length ? 'Pick a region:' : `Nothing found for “${q}”. Try a nearby city or county.`);
    $('place-results').replaceChildren(...results.map(p => {
      const name = p.display_name || p.name;
      return el('button', { type: 'button', textContent: name, onclick: () => setRegion({ placeId: p.id, name }) });
    }));
  } catch (err) { say('place-status', err.message, true); }
};

$('near-me').onclick = () => {
  const fail = () => say('place-status', "Couldn't get your location. Search for a place instead.", true);
  if (!navigator.geolocation) return fail();
  say('place-status', 'Finding you…');
  // One decimal (about 11 km) is plenty for a 50 km region and avoids sending an exact position.
  navigator.geolocation.getCurrentPosition(({ coords }) => setRegion({
    lat: +coords.latitude.toFixed(1), lng: +coords.longitude.toFixed(1), radius: 50, name: 'within 50 km of you',
  }), fail, { timeout: 15000 });
};
$('anywhere').onclick = () => setRegion(null);

// ---------- guest or account ----------
function showWelcome(signingIn = false) {
  session++; userRun++; listRun++;
  cloud.close();
  Object.assign(state, { mode: null, uid: '', email: '', user: null, finds: new Map(), marks: {}, fresh: new Set(), findsLoaded: false, list: null });
  store.set('mode', null);
  $('grid').replaceChildren();
  $('lens').classList.remove('busy');
  say('save-status', '');
  show(signingIn ? 'signin' : 'welcome');
}

function playAsGuest() {
  session++;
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
    $('password').value = '';
    Object.assign(state, { mode: 'account', uid: user.uid, email: user.email || '', user: inat, marks });
    store.set('mode', 'account');
    start();
  } catch (e) {
    if (run === session) say('auth-status', e.message, true);
  } finally { busyAuth(false); }
}

let watching = false;
async function openAuth() {
  showWelcome(true);
  await authStep('Connecting…', async () => {
    if (!watching) { watching = true; cloud.onSignedOut(() => { if (state.mode === 'account') showWelcome(); }); }
    return cloud.init(); // someone may still be signed in
  });
}

function drawAccount() {
  const signedIn = state.mode === 'account';
  say('account-status', signedIn ? `Signed in as ${state.email}. Your marks are saved to your account.`
    : 'Playing as a guest. Your marks are saved only in this browser.');
  $('go-sign-in').hidden = signedIn || !cloud.configured;
  $('sign-out').hidden = $('delete-account').hidden = !signedIn;
  $('delete-confirm').hidden = true;
}

// Guest marks for the same iNaturalist user that the account hasn't been offered yet.
function guestMarks() {
  if (state.mode !== 'account' || !state.user) return {};
  const offered = new Set(store.get('offered:' + state.uid));
  return Object.fromEntries(Object.entries(store.get('marks:' + state.user.login) || {}).filter(([id]) => !state.marks[id] && !offered.has(id)));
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
  try { await cloud.signOut(); showWelcome(); } catch (e) { say('account-status', e.message, true); }
};
$('delete-account').onclick = () => { $('delete-confirm').hidden = false; $('delete-no').focus(); };
$('delete-no').onclick = () => { $('delete-confirm').hidden = true; };
$('delete-yes').onclick = async () => {
  $('delete-yes').disabled = true;
  say('account-status', 'Deleting your account…');
  try { await cloud.deleteAccount(); showWelcome(); }
  catch (e) { say('account-status', e.message, true); }
  finally { $('delete-yes').disabled = false; }
};
if (!cloud.configured) { $('play-account').disabled = true; $('account-note').textContent = 'Accounts aren’t set up yet.'; }
$('google').hidden = location.protocol === 'file:'; // Google sign-in needs a real web address

$('open-setup').onclick = () => {
  $('username').value = state.user.login;
  drawRegion();
  show('setup');
};
$('close-setup').onclick = () => show('dex');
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
$('sort').onchange = e => { state.sort = e.target.value; newList(); };
$('search-form').onsubmit = e => { e.preventDefault(); state.q = $('search').value.trim(); newList(); };
$('search').oninput = e => { if (!e.target.value && state.q) { state.q = ''; newList(); } };
$('cheat').checked = state.cheat;
$('cheat').onchange = e => { state.cheat = e.target.checked; store.set('cheat', state.cheat); };

// People who used the app before accounts existed were guests.
const lastMode = store.get('mode') || (store.get('user') ? 'guest' : null);
if (lastMode === 'account' && cloud.configured) openAuth();
else if (lastMode === 'guest') playAsGuest();
else showWelcome();
