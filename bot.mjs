#!/usr/bin/env node
// London flat bot: searches Rightmove, OnTheMarket and OpenRent for rentals in the
// areas in config.json, keeps the ones under budget, tells you about new listings and price
// drops, and uploads the map page to GitHub Pages. No dependencies (Node 18+).
//
//   node bot.mjs            normal run: alert on new listings / price drops
//   node bot.mjs --dry      search and print, but don't save state or notify
//   node bot.mjs --test-notify   send a test notification and exit
//   node bot.mjs --publish  upload the current map page to GitHub Pages and exit

import { readFileSync, writeFileSync, existsSync, appendFileSync, copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));
if (!existsSync(join(DIR, 'config.json'))) {
  console.error('No config.json yet. Copy the example and edit it:  cp config.example.json config.json');
  process.exit(1);
}
const CONFIG = JSON.parse(readFileSync(join(DIR, 'config.json'), 'utf8'));
// "bedrooms" is either one number (2) or a range ([1, 2]).
const [MIN_BEDS, MAX_BEDS] = [].concat(CONFIG.bedrooms, CONFIG.bedrooms).slice(0, 2).map(Number);
const BEDS_LABEL = MIN_BEDS === MAX_BEDS ? `${MIN_BEDS} bed` : `${MIN_BEDS} to ${MAX_BEDS} bed`;
// "mode": "buy" searches homes for sale (Rightmove and OnTheMarket) up to "maxPrice".
// Anything else is the original rental search up to "maxPricePcm" a month.
const BUY = CONFIG.mode === 'buy';
const MAX_PRICE = Number(BUY ? CONFIG.maxPrice : CONFIG.maxPricePcm);
if (!Number.isFinite(MAX_PRICE) || MAX_PRICE <= 0) {
  console.error(BUY ? 'config.json needs "maxPrice" (e.g. 800000) when "mode" is "buy".' : 'config.json needs "maxPricePcm" (e.g. 2400).');
  process.exit(1);
}
// Optional "minPrice": listings cheaper than this are ignored (0 = no floor).
const MIN_PRICE = Number(CONFIG.minPrice) || 0;
const PER = BUY ? '' : ' pcm'; // shown after prices
const MAX_PHOTOS = 8; // photos per listing on the map page (they come with the search results)
// Optional "favouriteAgents": ["Marsh & Parsons"]. Their listings get a star on the map,
// in alerts and in the list, and the map can show only them.
const agentKey = (name) => String(name || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '');
const FAV_AGENTS = [].concat(CONFIG.favouriteAgents || []).map(agentKey).filter(Boolean);
const isFav = (agent) => FAV_AGENTS.some((f) => agentKey(agent).includes(f));
const STATE_FILE = join(DIR, 'seen.json');
const DIGEST_FILE = join(DIR, 'digest.html');
const STATUS_FILE = join(DIR, 'status.json'); // last run's counts, read by listen.mjs
const SITE_DIR = join(DIR, 'site'); // scratch git folder for uploading the map
const LOG_FILE = join(DIR, 'bot.log');
const DRY = process.argv.includes('--dry');

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  if (!DRY) appendFileSync(LOG_FILE, line + '\n');
}

// ---------------------------------------------------------------- fetching

let lastFetch = 0;
async function getHtml(url) {
  // Be polite: at least 1.5 s between requests, one retry on failure.
  for (let attempt = 0; attempt < 2; attempt++) {
    const wait = lastFetch + 1500 - Date.now();
    if (wait > 0) await sleep(wait);
    lastFetch = Date.now();
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'en-GB,en;q=0.9', Accept: 'text/html' },
      });
      if (res.ok) return await res.text();
      log(`HTTP ${res.status} for ${url}`);
    } catch (e) {
      log(`fetch error for ${url}: ${e.message}`);
    }
    await sleep(4000);
  }
  return null;
}

function nextData(html) {
  const m = html && html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  return m ? JSON.parse(m[1]) : null;
}

// ---------------------------------------------------------------- sources
// Each source returns normalised listings:
// { source, id, url, pcm, beds, title, address, lat, lng, listed, image, shared }

function toPcm(amount, frequency) {
  switch ((frequency || 'monthly').toLowerCase()) {
    case 'weekly': return Math.round((amount * 52) / 12);
    case 'daily': return Math.round((amount * 365) / 12);
    case 'quarterly': return Math.round(amount / 3);
    case 'yearly': case 'annually': return Math.round(amount / 12);
    default: return amount;
  }
}

// Furnishing isn't in the listing data, so each site is also searched once per furnish type
// and listings are tagged by which of those searches they turn up in.
// Result: 'furnished' | 'part' | 'flexible' (furnished or unfurnished) | 'unfurnished' | null (not stated)
function furnishFrom(tags) {
  if (!tags || !tags.size) return null;
  const furnished = tags.has('furnished') || tags.has('part');
  if (furnished && tags.has('unfurnished')) return 'flexible';
  if (tags.has('furnished')) return 'furnished';
  if (tags.has('part')) return 'part';
  return 'unfurnished';
}

function furnishFromText(text) {
  const t = String(text || '').toLowerCase();
  if (/furnished or unfurnished|unfurnished or furnished|flexible furnish/.test(t)) return 'flexible';
  if (/part[- ]?furnished/.test(t)) return 'part';
  if (/\bunfurnished\b/.test(t)) return 'unfurnished';
  if (/\bfurnished\b/.test(t)) return 'furnished';
  return null;
}

// "718 sq. ft." / "398 sq ft floor area" -> 718 / 398
function parseSqft(text) {
  const m = String(text || '').match(/([\d,]{3,6})\s*sq\.?\s*ft/i);
  const n = m ? Number(m[1].replace(/,/g, '')) : 0;
  return n >= 150 && n <= 20000 ? n : null; // ignore placeholders like "1 sq ft"
}

// "SHARE_OF_FREEHOLD" / "Share of freehold" -> "Share of freehold"; unknown -> null.
function tenureLabel(raw) {
  const t = String(raw || '').replace(/_/g, ' ').trim().toLowerCase();
  if (!t || /unknown|not specified|ask agent/.test(t)) return null;
  return t[0].toUpperCase() + t.slice(1);
}

async function rightmoveSearch(name, region, extra = {}) {
  const props = [];
  for (let index = 0; index < 24 * (BUY ? 12 : 6); index += 24) {
    const url =
      `https://www.rightmove.co.uk/${BUY ? 'property-for-sale' : 'property-to-rent'}/find.html?` +
      new URLSearchParams({
        locationIdentifier: `REGION^${region}`,
        minBedrooms: MIN_BEDS,
        maxBedrooms: MAX_BEDS,
        maxPrice: MAX_PRICE,
        ...(MIN_PRICE ? { minPrice: MIN_PRICE } : {}),
        radius: '0.0',
        // For sale: sold-subject-to-contract listings are left out by default.
        ...(BUY
          ? { dontShow: 'retirement,sharedOwnership' }
          : { includeLetAgreed: 'false', dontShow: 'houseShare,retirement,student' }),
        ...extra,
        index,
      });
    const d = nextData(await getHtml(url));
    const sr = d?.props?.pageProps?.searchResults;
    if (!sr) { log(`Rightmove ${name}: no data (page layout may have changed)`); return null; }
    props.push(...(sr.properties || []));
    const total = Number(String(sr.resultCount || '0').replace(/,/g, ''));
    if (index + 24 >= total) break;
  }
  return props;
}

async function rightmove() {
  const out = [];
  const tags = new Map(); // id -> Set of furnish tags
  for (const [name, region] of Object.entries(CONFIG.rightmoveRegions)) {
    const props = await rightmoveSearch(name, region);
    if (!props?.length) continue;
    for (const [tag, value] of BUY ? [] : [['furnished', 'furnished'], ['part', 'partFurnished'], ['unfurnished', 'unfurnished']]) {
      for (const p of (await rightmoveSearch(name, region, { furnishTypes: value })) || []) {
        const id = String(p.id);
        if (!tags.has(id)) tags.set(id, new Set());
        tags.get(id).add(tag);
      }
    }
    {
      for (const p of props) {
        out.push({
          source: 'Rightmove',
          id: String(p.id),
          url: `https://www.rightmove.co.uk/properties/${p.id}`,
          pcm: toPcm(p.price?.amount, p.price?.frequency),
          beds: p.bedrooms,
          title: `${p.bedrooms} bed ${(p.propertySubType || 'property').toLowerCase()}`,
          address: (p.displayAddress || '').replace(/\s+/g, ' ').trim(),
          summary: p.summary || '',
          lat: p.location?.latitude,
          lng: p.location?.longitude,
          listed: p.firstVisibleDate || p.listingUpdate?.listingUpdateDate || null,
          available: p.letAvailableDate || null,
          image: p.images?.[0]?.srcUrl || null,
          images: (p.images || []).map((im) => im.srcUrl).filter(Boolean).slice(0, MAX_PHOTOS),
          agent: p.customer?.brandTradingName || '',
          sqft: parseSqft(p.displaySize),
          tenure: tenureLabel(p.tenure?.tenureType),
          qualifier: p.price?.displayPrices?.[0]?.displayPriceQualifier || '',
          auction: !!p.auction,
          shared: /house ?share|\broom\b/i.test(p.propertySubType || ''),
        });
      }
    }
  }
  for (const l of out) l.furnish = furnishFrom(tags.get(l.id)) || furnishFromText(l.summary);
  return out;
}

async function onthemarketSearch(slug, extra = {}) {
  const list = [];
  const ids = new Set();
  for (let page = 1; page <= (BUY ? 10 : 5); page++) {
    const url =
      `https://www.onthemarket.com/${BUY ? 'for-sale' : 'to-rent'}/property/${slug}/?` +
      new URLSearchParams({
        'min-bedrooms': MIN_BEDS,
        'max-bedrooms': MAX_BEDS,
        'max-price': MAX_PRICE,
        ...(MIN_PRICE ? { 'min-price': MIN_PRICE } : {}),
        ...extra,
        ...(page > 1 ? { page } : {}),
      });
    const d = nextData(await getHtml(url));
    const r = d?.props?.pageProps?.initialReduxState?.results;
    if (!r) { log(`OnTheMarket ${slug}: no data (page layout may have changed)`); return null; }
    let added = 0;
    // Only `list` matches the search; `suggestedProperties` are outside the criteria.
    for (const p of r.list || []) {
      if (ids.has(p.id)) continue;
      ids.add(p.id);
      list.push(p);
      added++;
    }
    if (added === 0 || (r.list || []).length < 20) break;
  }
  return list;
}

async function onthemarket() {
  const out = [];
  const tags = new Map();
  for (const slug of CONFIG.onthemarketSlugs) {
    const list = await onthemarketSearch(slug);
    if (!list?.length) continue;
    for (const tag of BUY ? [] : ['furnished', 'part-furnished', 'unfurnished']) {
      for (const p of (await onthemarketSearch(slug, { furnished: tag })) || []) {
        const id = String(p.id);
        if (!tags.has(id)) tags.set(id, new Set());
        tags.get(id).add(tag === 'part-furnished' ? 'part' : tag);
      }
    }
    {
      for (const p of list) {
        const pcmMatch = String(p.price || '').match(/£([\d,]+)\s*pcm/i);
        const pwMatch = String(p.price || '').match(/£([\d,]+)\s*pw/i);
        const saleMatch = String(p.price || '').match(/£([\d,]+)/);
        const pcm = BUY
          ? (saleMatch ? Number(saleMatch[1].replace(/,/g, '')) : NaN)
          : pcmMatch
            ? Number(pcmMatch[1].replace(/,/g, ''))
            : pwMatch ? toPcm(Number(pwMatch[1].replace(/,/g, '')), 'weekly') : NaN;
        const tenureFeature = (p.features || []).map((f) => String(f).match(/^Tenure:\s*(.+)/i)).find(Boolean);
        out.push({
          source: 'OnTheMarket',
          id: String(p.id),
          url: `https://www.onthemarket.com${p['details-url']}`,
          pcm,
          beds: p.bedrooms,
          title: p['property-title'] || '',
          address: p.address || '',
          summary: (p.features || []).join(' | '),
          lat: p.location?.lat,
          lng: p.location?.lon,
          listed: null,
          available: null,
          image: p['cover-image']?.default || p.images?.[0]?.default || null,
          images: [...new Set([p['cover-image']?.default, ...(p.images || []).map((im) => im.default)].filter(Boolean))].slice(0, MAX_PHOTOS),
          agent: p.agent?.name || '',
          label: p['days-since-added-reduced'] || '',
          sqft: parseSqft((p.features || []).join(' | ')),
          tenure: tenureLabel(tenureFeature?.[1]),
          qualifier: p['price-qualifier'] || '',
          auction: /auction/i.test(`${p['price-qualifier'] || ''} ${p['main-label'] || ''}`),
          // Careful: "2 bedroom flat" contains "room", so match whole words only.
          shared: /\broom\b|house ?share|flat ?share/i.test(p['property-title'] || ''),
        });
      }
    }
  }
  for (const l of out) l.furnish = furnishFrom(tags.get(l.id)) || furnishFromText(l.summary);
  return out;
}

function jsArray(html, name) {
  const m = html.match(new RegExp(`var ${name} = \\[([\\s\\S]*?)\\];`));
  if (!m) return [];
  return m[1].split(',').map((s) => s.trim()).filter((s) => s !== '').map((s) => s.replace(/^['"]|['"]$/g, ''));
}

async function openrent() {
  const byId = new Map();
  const cards = {};
  for (const term of CONFIG.openrentTerms) {
    // OpenRent ignores most filter params server-side, so everything is filtered below.
    const url =
      'https://www.openrent.co.uk/properties-to-rent/?' +
      new URLSearchParams({
        term,
        prices_max: MAX_PRICE,
        bedrooms_min: MIN_BEDS,
        bedrooms_max: MAX_BEDS,
      });
    const html = await getHtml(url);
    if (!html) continue;
    const ids = jsArray(html, 'PROPERTYIDS');
    if (!ids.length) { log(`OpenRent ${term}: no data (page layout may have changed)`); continue; }
    const prices = jsArray(html, 'prices');
    const beds = jsArray(html, 'bedrooms');
    const shared = jsArray(html, 'isshared');
    const studio = jsArray(html, 'isstudio');
    const lats = jsArray(html, 'PROPERTYLISTLATITUDES');
    const lngs = jsArray(html, 'PROPERTYLISTLONGITUDES');
    const listedMs = jsArray(html, 'dateFirstListedMs');
    const live = jsArray(html, 'islivelistBool');
    const furn = jsArray(html, 'furnished');
    const unfurn = jsArray(html, 'unfurnished');
    // Only the first ~20 results are rendered as cards (with title, link and photo);
    // the rest are lazy-loaded, so their details are filled in later by openrentDetails().
    for (const m of html.matchAll(/<a href="(\/property-to-rent\/[^"]*\/(\d+))"[^>]*>([\s\S]*?)<\/a>/g)) {
      if (cards[m[2]]) continue;
      const alt = m[3].match(/alt="([^"]*)"/);
      const img = m[3].match(/src="(\/\/imagescdn\.openrent\.co\.uk[^"]+)"/);
      cards[m[2]] = { href: m[1], title: alt?.[1], image: img ? 'https:' + img[1] : null };
    }
    ids.forEach((id, i) => {
      if (live[i] === '0' || byId.has(id)) return;
      byId.set(id, {
        source: 'OpenRent',
        id,
        url: `https://www.openrent.co.uk/${id}`,
        pcm: Number(prices[i]),
        beds: Number(beds[i]),
        title: `${beds[i]} bed property`,
        address: '',
        summary: 'Direct from landlord (no agent fees)',
        lat: Number(lats[i]),
        lng: Number(lngs[i]),
        listed: listedMs[i] ? new Date(Number(listedMs[i])).toISOString() : null,
        available: null,
        image: null,
        agent: 'Landlord',
        shared: shared[i] === '1' || studio[i] === '1',
        furnish:
          furn[i] === '1' && unfurn[i] === '1' ? 'flexible'
          : furn[i] === '1' ? 'furnished'
          : unfurn[i] === '1' ? 'unfurnished' : null,
      });
    });
  }
  for (const l of byId.values()) {
    const card = cards[l.id];
    if (card) applyOpenrentSlug(l, card.href, card.title, card.image);
  }
  return [...byId.values()];
}

// "/property-to-rent/london/2-bed-flat-cassidy-road-sw6/3047077" -> title + address with postcode.
function applyOpenrentSlug(l, href, title, image) {
  l.url = `https://www.openrent.co.uk${href}`;
  const slug = href.split('/').slice(-2, -1)[0] || '';
  const words = slug.split('-');
  const pc = /^(sw|se|nw|ec|wc|w|e|n)\d{1,2}[a-z]?$/.test(words.at(-1)) ? words.pop().toUpperCase() : '';
  const fromSlug = words.join(' ').replace(/^(\d+) bed (\w+) /, (_, n, t) => `${n} Bed ${t[0].toUpperCase()}${t.slice(1)}, `);
  const t = title || fromSlug.replace(/\b[a-z]/g, (c) => c.toUpperCase()) + (pc ? `, ${pc}` : '');
  l.title = t.split(',')[0];
  l.address = t.split(',').slice(1).join(',').trim();
  if (image) l.image = image;
}

// For matching OpenRent listings without a card, follow the short link's redirect to get
// the descriptive slug (address + postcode). One cheap request per new listing.
async function openrentDetails(listings, seen) {
  for (const l of listings) {
    if (l.source !== 'OpenRent' || l.address) continue;
    const cached = seen[key(l)];
    if (cached?.href) { applyOpenrentSlug(l, cached.href); continue; }
    const wait = lastFetch + 1500 - Date.now();
    if (wait > 0) await sleep(wait);
    lastFetch = Date.now();
    try {
      const res = await fetch(l.url, { redirect: 'manual', headers: { 'User-Agent': UA } });
      const loc = res.headers.get('location');
      if (loc) applyOpenrentSlug(l, new URL(loc, 'https://www.openrent.co.uk').pathname);
    } catch (e) {
      log(`OpenRent lookup failed for ${l.id}: ${e.message}`);
    }
  }
}

// ---------------------------------------------------------------- listing details
// Floorplans, and often the floor area, lease length and service charge, are only on each
// listing's own page. That is one extra request per listing, made once: the result is kept in
// seen.json. At most "detailsPerRun" (default 40) are looked up per run, at the usual polite
// pace, so a big backlog fills in over a few runs. `--all-details` does them all in one go.
const DETAILS_PER_RUN = !BUY ? 0 : process.argv.includes('--all-details') ? Infinity : Number(CONFIG.detailsPerRun ?? 40);

async function listingDetails(l) {
  const html = await getHtml(l.url);
  if (!html) return null;
  if (l.source === 'Rightmove') {
    // PAGE_MODEL.data is a JSON string holding a flat array; objects refer to other entries by index.
    const m = html.match(/PAGE_MODEL = \{"data":("(?:[^"\\]|\\.)*")/);
    if (!m) return null;
    const arr = JSON.parse(JSON.parse(m[1]));
    const res = (n, depth = 0) => {
      if (typeof n !== 'number' || n < 0 || depth > 8) return undefined;
      const v = arr[n];
      if (Array.isArray(v)) return v.map((x) => res(x, depth + 1));
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, res(x, depth + 1)]));
      return v;
    };
    const pd = arr[arr[0]?.propertyData];
    if (!pd) return null;
    const sizings = res(pd.sizings) || [];
    const tenure = res(pd.tenure) || {};
    const costs = res(pd.livingCosts) || {};
    return {
      fp: (res(pd.floorplans) || []).map((f) => f?.url).filter(Boolean).slice(0, 3),
      sqft: Math.round(sizings.find((z) => z?.unit === 'sqft')?.minimumSize || 0) || null,
      lease: Number(tenure.yearsRemainingOnLease) || null,
      sc: Number(costs.annualServiceCharge) || null,
    };
  }
  if (l.source === 'OnTheMarket') {
    const p = nextData(html)?.props?.pageProps?.initialReduxState?.property;
    if (!p) return null;
    return {
      fp: (p.floorplans || []).map((f) => f?.largeUrl || f?.original).filter(Boolean).slice(0, 3),
      sqft: parseSqft(p.minimumArea),
      lease: null,
      sc: null,
    };
  }
  return null;
}

async function addDetails(matches, seen) {
  let fetched = 0;
  let waiting = 0;
  for (const l of matches) {
    const keys = [key(l), ...(l.alsoOn || []).map((a) => a.key)];
    let det = keys.map((k) => seen[k]?.det).find(Boolean);
    // A failed lookup is remembered as { miss: when } and tried again after a day.
    const stale = det?.miss && Date.now() - det.miss > 864e5;
    if ((!det || stale) && l.source !== 'OpenRent') {
      if (DRY || fetched >= DETAILS_PER_RUN) { waiting++; }
      else {
        fetched++;
        try {
          det = (await listingDetails(l)) || { miss: Date.now() };
        } catch (e) {
          log(`details failed for ${l.url}: ${e.message}`);
          det = { miss: Date.now() };
        }
        for (const k of keys) if (seen[k]) seen[k].det = det;
      }
    }
    if (det && !det.miss) {
      l.floorplans = det.fp || [];
      // Some listings carry a placeholder area such as 1 sq ft: ignore anything implausible.
      l.sqft ||= det.sqft >= 150 && det.sqft <= 20000 ? det.sqft : null;
      l.lease = det.lease;
      l.sc = det.sc;
    }
    // OnTheMarket puts the lease length in the tenure text: "Leasehold (86 years remaining)".
    if (!l.lease) l.lease = Number((/(\d+)\s*years? remaining/i.exec(l.tenure || '') || [])[1]) || null;
  }
  if (fetched || waiting) log(`details: looked up ${fetched} listing pages, ${waiting} still to do`);
}

// ---------------------------------------------------------------- filtering

function inPolygon(lat, lng, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [yi, xi] = poly[i];
    const [yj, xj] = poly[j];
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function areaFor(l) {
  if (!Number.isFinite(l.lat) || !Number.isFinite(l.lng)) return null;
  for (const [name, { polygon }] of Object.entries(CONFIG.areas)) {
    if (inPolygon(l.lat, l.lng, polygon)) return name;
  }
  return null;
}

// Last postcode district in the address, e.g. "Goldhawk Road, London, W12 8QQ" -> "W12".
function postcodeDistrict(address) {
  const all = [...String(address).toUpperCase().matchAll(/\b((?:SW|SE|NW|EC|WC|W|E|N)\d{1,2}[A-Z]?)(?=\s+\d[A-Z]{2}\b|\s*$|\s*,)/g)];
  return all.length ? all.at(-1)[1] : null;
}

// The outlines are approximate, so a stated postcode outside the target districts wins
// (keeps out Putney SW15, Shepherds Bush W12, Wandsworth SW18 etc. near the borders).
// Postcode district -> area label; listings stating any other district are dropped.
const AREA_BY_POSTCODE = CONFIG.postcodeAreas;

// A district can map to several areas (SW11 is North Battersea or Clapham): the outline
// picks between them, and the first is used if the outline says something else.
function postcodeOk(l) {
  const pc = postcodeDistrict(l.address);
  l.postcode = pc;
  const allowed = [].concat(AREA_BY_POSTCODE[pc] || []);
  if (allowed.length && !allowed.includes(l.area)) l.area = allowed[0];
  return !pc || allowed.length > 0;
}

// Studios are only excluded when the search starts at 1 bedroom or more.
const EXCLUDE = new RegExp(
  BUY
    ? `\\b(shared ownership|share to buy|${MIN_BEDS > 0 ? 'studio|' : ''}retirement|over (55|60)s?)\\b`
    : `\\b(room in|house ?share|flat ?share|${MIN_BEDS > 0 ? 'studio|' : ''}student|retirement|over 55s?|holiday let|short let)\\b`,
  'i',
);
// Parking spaces, garages and storage units are listed as 0 bedrooms; keep them out of studio searches.
const NOT_A_HOME = /\b(parking|garage|car ?space|storage|land|plot)\b/i;
const bedsOk = (l) =>
  Number(l.beds) >= MIN_BEDS && Number(l.beds) <= MAX_BEDS && !(Number(l.beds) === 0 && NOT_A_HOME.test(l.title || ''));

function keep(l) {
  if (!Number.isFinite(l.pcm) || l.pcm <= 0 || l.pcm > MAX_PRICE || l.pcm < MIN_PRICE) return false;
  if (!bedsOk(l)) return false;
  if (l.shared) return false;
  if (EXCLUDE.test(`${l.title} ${l.summary}`)) return false;
  l.fav = isFav(l.agent);
  l.area = areaFor(l);
  return !!l.area;
}

// One flat listed by two agents on the same site: same price and bedrooms, same spot, a
// different agent, and the same floor area where both give one. (Two flats in one block
// usually differ in price or are with the same agent.)
// "Marsh & Parsons - Notting Hill" and "Marsh & Parsons, North Kensington" are one brand. Two
// listings from one brand are treated as two flats (often two units in the same block).
const agentBrand = (name) => agentKey(String(name || '').split(/ - |,/)[0]);
function sameFlatTwoAgents(a, b) {
  return (
    BUY && !!a.agent && !!b.agent && agentBrand(a.agent) !== agentBrand(b.agent) &&
    a.pcm === b.pcm && Number(a.beds) === Number(b.beds) &&
    Math.abs(a.lat - b.lat) < 0.0002 && Math.abs(a.lng - b.lng) < 0.0003 &&
    (!a.sqft || !b.sqft || Math.abs(a.sqft - b.sqft) <= 15)
  );
}

// The shortlist / hidden marks made on the map page, which it syncs to marks.json on the "marks"
// branch of the map repo: { "<source>:<id>": { s: 'sl' | 'hid' | '', t, n, v } }. Read-only here.
// Returns null when there is no online map, the repo is private, or GitHub can't be reached.
async function readMarks() {
  const repo = CONFIG.site?.repo;
  if (!repo) return null;
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/contents/marks.json?ref=marks`, {
      headers: {
        Accept: 'application/vnd.github.raw',
        'User-Agent': 'london-flat-bot',
        // GitHub's servers share addresses, so anonymous requests from there are often rate-limited.
        ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const marks = await res.json();
    return marks && typeof marks === 'object' ? marks : null;
  } catch {
    return null;
  }
}

// The same flat is often on Rightmove and OnTheMarket: merge when position and price match.
function mergeDuplicates(listings) {
  const merged = [];
  for (const l of listings) {
    const twin = merged.find(
      (m) =>
        m.source !== l.source
          ? Math.abs(m.pcm - l.pcm) <= (BUY ? 1000 : 5) && Math.abs(m.lat - l.lat) < 0.0006 && Math.abs(m.lng - l.lng) < 0.0009
          : sameFlatTwoAgents(m, l),
    );
    if (twin) {
      twin.alsoOn = [...(twin.alsoOn || []), { source: l.source, url: l.url, key: key(l), agent: l.agent }];
      twin.image ||= l.image;
      if ((l.images?.length || 0) > (twin.images?.length || 0)) twin.images = l.images;
      twin.listed ||= l.listed;
      twin.furnish ||= l.furnish;
      twin.tenure ||= l.tenure;
      twin.sqft ||= l.sqft;
      // The card is credited to the favourite agent, but its first link still belongs to the
      // agent who posted that listing.
      if (l.fav && !twin.fav) { twin.fav = true; twin.ownAgent = twin.agent; twin.agent = l.agent; }
    } else merged.push(l);
  }
  return merged;
}

const key = (l) => `${l.source}:${l.id}`;

const FURNISH_LABEL = {
  furnished: 'Furnished',
  part: 'Part furnished',
  flexible: 'Furnished or unfurnished',
  unfurnished: 'Unfurnished',
};
// Lower is better when sorting with "furnished": "prefer".
const FURNISH_RANK = { furnished: 0, flexible: 1, part: 2, null: 3, unfurnished: 4 };
const furnishRank = (l) => (BUY || CONFIG.furnished === 'any' ? 0 : FURNISH_RANK[l.furnish ?? 'null']);

// "require" drops listings that say they're unfurnished (ones that don't say are kept).
const furnishOk = (l) => BUY || CONFIG.furnished !== 'require' || l.furnish !== 'unfurnished';

// The coloured chip on each listing: furnishing when renting, tenure when buying.
// 'f-yes' green, 'f-unk' blue, 'f-no' grey.
const chipClass = (l) =>
  BUY
    ? (/freehold/i.test(l.tenure || '') ? 'f-yes' : 'f-unk')
    : ['furnished', 'part', 'flexible'].includes(l.furnish) ? 'f-yes' : l.furnish === 'unfurnished' ? 'f-no' : 'f-unk';
const chipLabel = (l) =>
  BUY
    ? [l.tenure || 'Tenure not stated', l.auction ? 'Auction' : '', l.qualifier].filter(Boolean).join(' · ')
    : FURNISH_LABEL[l.furnish] || 'Furnishing not stated';
const GOOD_WORD = BUY ? 'freehold or share of freehold' : 'furnished';

// ---------------------------------------------------------------- output

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const money = (n) => '£' + Number(n).toLocaleString('en-GB');
const day = (iso) => (iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '');

// First photo is in the page; the rest are added when the card is hovered, touched or its
// arrows are used, so the page doesn't load thousands of images up front.
function photosHtml(l) {
  const imgs = l.images?.length ? l.images : l.image ? [l.image] : [];
  if (!imgs.length) return '<div class="noimg">No photo</div>';
  const first = `<img src="${esc(imgs[0])}" alt="" loading="lazy">`;
  if (imgs.length === 1) return first;
  return `<div class="phwrap"><div class="photos" data-more="${esc(JSON.stringify(imgs.slice(1)))}">${first}</div><button type="button" class="ph prev" aria-label="Previous photo">&#8249;</button><button type="button" class="ph next" aria-label="Next photo">&#8250;</button><span class="phn">1/${imgs.length}</span></div>`;
}

function writeDigest(listings, ranAt) {
  const cards = listings
    .map((l, i) => {
      const badges = [
        l.isNew ? '<span class="b new">NEW</span>' : '',
        l.fav ? '<span class="b fav">★ Favourite agent</span>' : '',
        l.dropFrom ? `<span class="b drop">was ${money(l.dropFrom)}</span>` : '',
      ].join('');
      const sites = [{ source: l.source, url: l.url, agent: l.ownAgent || l.agent }, ...(l.alsoOn || [])];
      // When one site has the flat twice (two agents), say which agent each link is.
      const links = sites
        .map((s) => {
          const twice = sites.filter((o) => o.source === s.source).length > 1;
          return `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.source)}${twice && s.agent ? ` (${esc(s.agent.split(/[-,]/)[0].trim())})` : ''}</a>`;
        })
        .join(' · ');
      const shortLease = BUY && l.lease && l.lease < 85 && chipClass(l) !== 'f-yes';
      return `<article id="l${i}" data-i="${i}" data-pcm="${l.pcm}" data-f="${chipClass(l)}" data-area="${esc(l.area)}" data-fav="${l.fav ? 1 : 0}" data-sqft="${l.sqft || ''}" data-lease="${l.lease || ''}" data-auc="${l.auction ? 1 : 0}" data-listed="${Date.parse(l.listed || '') || ''}" data-fp="${esc(JSON.stringify(l.floorplans || []))}" data-keys="${esc([key(l), ...(l.alsoOn || []).map((a) => a.key)].join('|'))}" class="${l.isNew || l.dropFrom ? 'is-new' : ''}">
  ${photosHtml(l)}
  <div class="body">
    <div class="top"><strong class="price">${money(l.pcm)}${PER}</strong>${badges}</div>
    <div class="title">${esc(l.title)}${l.sqft ? ` · ${l.sqft.toLocaleString('en-GB')} sq ft` : ''}</div>
    <div class="addr">${esc(l.address)}</div>
    <div><span class="chip ${chipClass(l)}">${esc(chipLabel(l))}</span>${shortLease ? ` <span class="chip f-warn">Short lease: ${l.lease} yrs</span>` : ''}</div>
    <div class="meta">${esc(l.area)}${l.agent ? ' · ' + esc(l.agent) : ''}${l.listed ? ' · listed ' + day(l.listed) : ''}${l.available ? ' · available ' + day(l.available) : ''}${l.label ? ' · ' + esc(l.label) : ''}${BUY && l.sqft ? ' · ' + money(Math.round(l.pcm / l.sqft)) + '/sq ft' : ''}${l.lease ? ' · ' + l.lease + ' yr lease' : ''}${l.sc ? ' · service charge ' + money(l.sc) + '/yr' : ''}</div>
    <div class="links">${links}${l.floorplans?.length ? ` · <a href="${esc(l.floorplans[0])}" target="_blank" rel="noopener">Floorplan</a>` : ''}</div>
    <div class="acts"><button type="button" class="slb">♡ Shortlist</button><button type="button" class="hideb">Hide</button></div>
    <div class="track"><select class="stat" aria-label="Viewing status"><option value="">Status…</option><option value="toview">To view</option><option value="booked">Viewing booked</option><option value="viewed">Viewed</option><option value="offer">Offer made</option><option value="out">Ruled out</option></select><input class="note" type="text" maxlength="200" placeholder="Your notes" aria-label="Your notes"></div>
  </div>
</article>`;
    })
    .join('\n');
  const newCount = listings.filter((l) => l.isNew || l.dropFrom).length;
  const furnishedCount = listings.filter((l) => chipClass(l) === 'f-yes').length;
  const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
  const pins = listings.map((l, i) => ({
    i, lat: l.lat, lng: l.lng, pcm: l.pcm, f: chipClass(l), fresh: !!(l.isNew || l.dropFrom), fav: !!l.fav,
    title: l.title, address: l.address, furnish: chipLabel(l),
    image: l.image, url: l.url, source: l.source,
  }));
  const cheapest = listings.length ? Math.min(...listings.map((l) => l.pcm)) : MAX_PRICE;
  const priceRound = BUY ? 25000 : 100;
  const priceMin = Math.max(0, Math.min(Math.floor(cheapest / priceRound) * priceRound, MAX_PRICE - priceRound));
  const areas = Object.entries(CONFIG.areas).map(([name, a]) => ({ name, polygon: a.polygon }));
  const areaToggles = areas
    .map(({ name }) => {
      const n = listings.filter((l) => l.area === name).length;
      return `<label class="ac"><input type="checkbox" value="${esc(name)}" checked> ${esc(name)} <span class="n">${n}</span></label>`;
    })
    .join('');
  const html = `<!doctype html><html lang="en-GB"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Flat Hunt</title>
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css">
<style>
:root{--bg:#f6f5f2;--card:#fff;--text:#1d1d1f;--muted:#6b6b70;--line:#e3e1dc;--accent:#0a6c4f;--new:#d9480f;
  --fyes:#0a7d55;--funk:#5b6b85;--fno:#9a9aa0;--area:#2f5fb3}
@media (prefers-color-scheme:dark){:root{--bg:#141416;--card:#1e1e21;--text:#ececef;--muted:#9a9aa2;--line:#2e2e33;--accent:#4cc79a;--new:#ff8a4c;
  --fyes:#2fae7d;--funk:#7d8db0;--fno:#6c6c73;--area:#7aa2ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
header{padding:20px 16px 12px;border-bottom:1px solid var(--line)}h1{margin:0 0 4px;font-size:22px}header p{margin:0;color:var(--muted)}
.bar{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;margin-top:10px;font-size:14px}
.bar select{font:inherit;padding:4px 8px;border-radius:6px;border:1px solid var(--line);background:var(--card);color:var(--text)}
.key{display:flex;gap:12px;color:var(--muted);font-size:13px}.key span::before{content:"";display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:5px;vertical-align:-1px;background:var(--c)}
.wrap{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr)}
#map{position:sticky;top:0;height:100vh;border-right:1px solid var(--line)}
main{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px;padding:16px;align-content:start}
@media (max-width:820px){.wrap{display:block}#map{position:relative;height:55vh;border-right:0;border-bottom:1px solid var(--line)}}
article{background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden;display:flex;flex-direction:column;transition:box-shadow .2s,border-color .2s}
article.is-new{border-color:var(--new)}article.hl{box-shadow:0 0 0 3px var(--accent)}
article[data-f="f-no"]{opacity:.72}
img,.noimg{width:100%;aspect-ratio:3/2;object-fit:cover;display:block;background:var(--line)}
.noimg{display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:13px}
.revopen{font-weight:700;color:#fff!important;background:var(--accent)!important;border-color:var(--accent)!important}
.rev{position:fixed;inset:0;z-index:5000;background:var(--bg);display:flex;flex-direction:column;align-items:center;padding:10px 12px 14px;gap:10px;overflow:hidden}
.revtop{display:flex;justify-content:space-between;align-items:center;width:100%;max-width:520px;font-size:14px;color:var(--muted)}
.revtop button,.revbtns button{font:inherit;border-radius:999px;border:1px solid var(--line);background:var(--card);color:var(--text);cursor:pointer;padding:6px 14px}
.revcard{width:100%;max-width:520px;flex:1;min-height:0;background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden;display:flex;flex-direction:column;touch-action:pan-y;user-select:none;-webkit-user-select:none;position:relative;cursor:grab}
.revphoto{position:relative;flex:1;min-height:120px;background:var(--line)}
.revphoto>img{position:absolute;inset:0;width:100%;height:100%;aspect-ratio:auto;object-fit:cover;pointer-events:none}
.revphoto>img.revplan{object-fit:contain;background:#fff}
.revmap{position:absolute;inset:0}
.revlink{position:absolute;top:20px;right:8px;z-index:1000;background:rgba(0,0,0,.62);color:#fff;font-size:13px;font-weight:600;padding:6px 12px;border-radius:999px;text-decoration:none}
.revtabs{position:absolute;bottom:8px;left:50%;transform:translateX(-50%);display:flex;gap:2px;background:rgba(0,0,0,.6);padding:3px;border-radius:999px;z-index:1000;white-space:nowrap}
.revtabs button{font:inherit;font-size:12px;font-weight:600;border:0;border-radius:999px;padding:5px 11px;background:none;color:#fff;cursor:pointer}
.revtabs button.on{background:#fff;color:#111}.revtabs button:disabled{opacity:.45;cursor:default}
.revdots{position:absolute;top:8px;left:8px;right:8px;display:flex;gap:4px}.revdots i{flex:1;height:3px;border-radius:2px;background:rgba(255,255,255,.45)}.revdots i.on{background:#fff}
.revstamp{position:absolute;top:28px;font-size:28px;font-weight:800;padding:2px 12px;border:4px solid;border-radius:8px;opacity:0;background:rgba(0,0,0,.25)}
.revstamp.yes{left:16px;color:#40c98f;transform:rotate(-12deg)}.revstamp.no{right:16px;color:#ff6b6b;transform:rotate(12deg)}
.revcard .body{flex:0 0 auto;max-height:45%;overflow:auto}
.revbtns{display:flex;gap:12px;width:100%;max-width:520px}.revbtns button{flex:1;font-size:17px;font-weight:700;padding:12px 8px}
.rno{color:#e03131!important}.ryes{color:#fff!important;background:#c2255c!important;border-color:#c2255c!important}
.revhint{margin:0;color:var(--muted);font-size:12px;text-align:center}
.revdone{padding:48px 20px;text-align:center;margin:auto}
.syncb{font:inherit;font-size:13px;padding:3px 10px;border-radius:999px;border:1px solid var(--line);background:none;color:var(--accent);cursor:pointer}
.acts{display:flex;gap:6px;margin-top:6px}.acts button{font:inherit;font-size:13px;padding:3px 10px;border-radius:999px;border:1px solid var(--line);background:none;color:var(--text);cursor:pointer}
article.sl{border-color:#c2255c}article.sl .slb{background:#c2255c;border-color:#c2255c;color:#fff}article.hid{opacity:.5}
.pin.sl{box-shadow:0 0 0 3px #c2255c,0 1px 3px rgba(0,0,0,.35)}
.phwrap{position:relative}.photos{display:flex;overflow-x:auto;scroll-snap-type:x mandatory;scrollbar-width:none}.photos::-webkit-scrollbar{display:none}
.photos img{flex:0 0 100%;scroll-snap-align:start}
.ph{position:absolute;top:50%;transform:translateY(-50%);border:0;border-radius:50%;width:30px;height:30px;padding:0;background:rgba(0,0,0,.5);color:#fff;font-size:20px;line-height:1;cursor:pointer;opacity:0;transition:opacity .15s}
.phwrap:hover .ph{opacity:1}.ph.prev{left:6px}.ph.next{right:6px}@media (hover:none){.ph{opacity:.85}}
.phn{position:absolute;right:8px;bottom:6px;background:rgba(0,0,0,.55);color:#fff;font-size:11px;padding:1px 7px;border-radius:999px;pointer-events:none}
.body{padding:10px 12px 12px;display:flex;flex-direction:column;gap:3px}
.top{display:flex;align-items:center;gap:8px}.price{font-size:17px}
.b{font-size:11px;font-weight:700;padding:2px 6px;border-radius:4px;color:#fff;background:var(--new)}.b.drop{background:var(--accent)}.b.fav{background:#b7791f}
.title{font-weight:600}.addr,.meta{color:var(--muted);font-size:13px}
.chip{display:inline-block;font-size:12px;font-weight:600;padding:1px 7px;border-radius:999px;border:1px solid currentColor}
.chip.f-yes{color:var(--fyes)}.chip.f-unk{color:var(--funk)}.chip.f-no{color:var(--fno)}.chip.f-warn{color:#e03131}
.track{display:none;gap:6px;margin-top:6px}article.sl .track{display:flex}
.track select,.track input{font:inherit;font-size:13px;padding:4px 8px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--text);min-width:0}.track input{flex:1}
.bar2{margin-top:8px}
.links{margin-top:4px}.links a{color:var(--accent);font-weight:600;text-decoration:none}
.pin{background:var(--c);color:#fff;font:700 12px/1 -apple-system,sans-serif;padding:4px 6px;border-radius:6px;white-space:nowrap;
  box-shadow:0 1px 3px rgba(0,0,0,.35);border:2px solid #fff;transform:translate(-50%,-100%);position:absolute;cursor:pointer}
.pin.fresh{border-color:var(--new)}.pin.fav{box-shadow:0 0 0 2px #e0a526,0 1px 3px rgba(0,0,0,.35)}.pin.hl{z-index:1000;outline:3px solid var(--accent)}
.leaflet-div-icon{background:none;border:0}
.pop{width:220px;font:13px/1.4 -apple-system,sans-serif}.pop img{width:100%;aspect-ratio:3/2;object-fit:cover;border-radius:6px;margin-bottom:6px}
.pop b{font-size:15px}.pop a{font-weight:600}
.hidden{display:none!important}
.price-filter{display:flex;align-items:center;gap:10px;font-size:14px;flex:1 1 320px;max-width:520px}
.price-filter input{flex:1;accent-color:var(--accent);min-width:120px}
.price-filter output{font-weight:700;font-variant-numeric:tabular-nums;min-width:5.5em}
.areas{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:10px;font-size:13px}
.areas>b{font-weight:600;margin-right:4px;font-size:14px}
.ac{display:inline-flex;align-items:center;gap:5px;padding:3px 10px 3px 7px;border:1px solid var(--line);border-radius:999px;
  background:var(--card);cursor:pointer;user-select:none}
.ac input{accent-color:var(--accent);margin:0}
.ac .n{color:var(--muted);font-variant-numeric:tabular-nums}
.ac:not(:has(input:checked)){opacity:.55;text-decoration:line-through}
.areas button{font:inherit;padding:3px 10px;border-radius:999px;border:1px solid var(--line);background:none;color:var(--accent);cursor:pointer}
</style></head><body>
<header><h1>Flat hunt: ${BEDS_LABEL}s ${BUY ? 'to buy ' : ''}${MIN_PRICE ? `from ${money(MIN_PRICE)} ` : ''}up to ${money(MAX_PRICE)}${PER}</h1>
<p>${listings.length} current matches (${furnishedCount} ${GOOD_WORD}) across ${esc(Object.keys(CONFIG.areas).join(', '))} · ${newCount} new or reduced this run · checked ${new Date(ranAt).toLocaleString('en-GB')}</p>
<div class="bar"><label class="price-filter">Max ${BUY ? 'price' : 'rent'}
  <input type="range" id="maxPrice" min="${priceMin}" max="${MAX_PRICE}" step="${BUY ? 5000 : 25}" value="${MAX_PRICE}">
  <output id="maxPriceOut">${money(MAX_PRICE)}</output></label>
<label>Show <select id="filter">
  <option value="all">All matches</option>
  ${BUY ? '<option value="yes">Freehold or share of freehold only</option>' : '<option value="notno">Hide unfurnished</option>\n  <option value="yes">Furnished only</option>'}
</select></label>${FAV_AGENTS.length ? `<label><input type="checkbox" id="favOnly"> ★ Favourite agents only (${listings.filter((l) => l.fav).length})</label>` : ''}<button type="button" id="revOpen" class="syncb revopen">▶ Review <span id="revCount">0</span> to go</button><label><input type="checkbox" id="slOnly"> ♥ Shortlist only (<span id="slCount">0</span>)</label><label><input type="checkbox" id="showHidden"> Show hidden (<span id="hidCount">0</span>)</label>${CONFIG.site?.repo ? '<button type="button" id="syncBtn" class="syncb"></button>' : ''}<span id="count"></span>
<span class="key">${BUY ? '<span style="--c:var(--fyes)">Freehold or share of freehold</span><span style="--c:var(--funk)">Leasehold or not stated</span>' : '<span style="--c:var(--fyes)">Furnished</span><span style="--c:var(--funk)">Not stated</span><span style="--c:var(--fno)">Unfurnished</span>'}</span></div>
${BUY ? `<div class="bar bar2"><label>Sort <select id="sortBy">
  <option value="">New and favourites first</option>
  <option value="priceAsc">Price: low to high</option>
  <option value="priceDesc">Price: high to low</option>
  <option value="ppsf">£ per sq ft: low to high</option>
  <option value="size">Largest first</option>
  <option value="lease">Longest lease first</option>
  <option value="newest">Newest listed first</option>
</select></label>
<label>Min size <select id="minSize"><option value="0">Any</option>${[450, 500, 550, 600, 650, 700, 800, 900].map((n) => `<option value="${n}">${n} sq ft</option>`).join('')}</select></label>
<label>Min lease <select id="minLease"><option value="0">Any</option>${[80, 90, 100, 125, 150].map((n) => `<option value="${n}">${n}+ years</option>`).join('')}</select></label>
<label><input type="checkbox" id="knownOnly"> Hide flats with size or lease not stated</label>
<label><input type="checkbox" id="noAuction"> Hide auctions (${listings.filter((l) => l.auction).length})</label></div>` : ''}
<div class="areas" id="areas"><b>Areas</b>${areaToggles}<button type="button" id="allAreas">All on</button></div>
</header>
<div class="wrap"><div id="map"></div>
<main>${cards || '<p>No matches right now.</p>'}</main></div>
<div id="rev" class="rev hidden">
  <div class="revtop"><button type="button" id="revClose">✕ Close</button><span id="revProg"></span><button type="button" id="revUndo">↶ Undo</button></div>
  <div id="revCard" class="revcard"></div>
  <div class="revbtns"><button type="button" id="revNo" class="rno">✕ No</button><button type="button" id="revSkip">Later</button><button type="button" id="revYes" class="ryes">♥ Yes</button></div>
  <p class="revhint">Swipe right for yes, left for no, or use the ← → keys. Tap the sides of the photo for more photos; Floorplan and Map are under the photo (keys F and M); O opens the listing.</p>
</div>
<script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"></script>
<script>
const PINS = ${json(pins)};
const AREAS = ${json(areas)};
const BUY = ${json(BUY)};
const PER = ${json(PER)};
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const dark = matchMedia('(prefers-color-scheme: dark)').matches;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const markers = {};
const outlines = {};
let map;
if (window.L) {
  map = L.map('map', { scrollWheelZoom: true });
  // Esri street map: works from a local file with no API key.
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19,
    attribution: 'Tiles &copy; Esri, HERE, Garmin, &copy; OpenStreetMap contributors',
  }).addTo(map);
  const bounds = [];
  for (const a of AREAS) {
    outlines[a.name] = L.polygon(a.polygon, { color: css('--area'), weight: 2, dashArray: '6 6', fillOpacity: 0.05 })
      .bindTooltip(a.name, { sticky: true }).addTo(map);
    bounds.push(...a.polygon);
  }
  const colour = { 'f-yes': '--fyes', 'f-unk': '--funk', 'f-no': '--fno' };
  for (const p of PINS) {
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) continue;
    const label = BUY ? '£' + Math.round(p.pcm / 1000) + 'k' : '£' + p.pcm.toLocaleString('en-GB');
    const icon = L.divIcon({ className: '', iconSize: [0, 0],
      html: '<div class="pin' + (p.fresh ? ' fresh' : '') + (p.fav ? ' fav' : '') + '" style="--c:var(' + colour[p.f] + ')">' + (p.fav ? '★ ' : '') + label + '</div>' });
    const m = L.marker([p.lat, p.lng], { icon, zIndexOffset: p.f === 'f-yes' ? 500 : p.f === 'f-no' ? 0 : 250 }).addTo(map);
    m.bindPopup('<div class="pop">' + (p.image ? '<img src="' + esc(p.image) + '" alt="">' : '') +
      '<b>£' + p.pcm.toLocaleString('en-GB') + PER + '</b><br>' + esc(p.title) + '<br>' + esc(p.address) +
      '<br><i>' + esc(p.furnish) + '</i><br><a href="' + esc(p.url) + '" target="_blank" rel="noopener">View on ' + esc(p.source) + '</a></div>');
    m.on('click', () => {
      const card = document.getElementById('l' + p.i);
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      card.classList.add('hl'); setTimeout(() => card.classList.remove('hl'), 1600);
    });
    markers[p.i] = m;
  }
  map.fitBounds(bounds, { padding: [20, 20] });
} else {
  document.getElementById('map').innerHTML = '<p style="padding:16px">Map needs an internet connection.</p>';
}
// Hovering a card highlights its pin.
document.querySelectorAll('article').forEach((card) => {
  const m = markers[card.dataset.i];
  if (!m) return;
  card.addEventListener('mouseenter', () => m.getElement()?.firstChild?.classList.add('hl'));
  card.addEventListener('mouseleave', () => m.getElement()?.firstChild?.classList.remove('hl'));
  card.querySelector('.title').style.cursor = 'pointer';
  card.querySelector('.title').addEventListener('click', () => { map.setView(m.getLatLng(), 16); m.openPopup(); });
});
// Photo strips: swipe, or use the arrows. Extra photos load on first hover, touch or arrow.
document.querySelectorAll('.phwrap').forEach((w) => {
  const strip = w.querySelector('.photos');
  const more = JSON.parse(strip.dataset.more || '[]');
  const counter = w.querySelector('.phn');
  let loaded = false;
  const load = () => {
    if (loaded) return;
    loaded = true;
    for (const u of more) { const im = new Image(); im.alt = ''; im.loading = 'lazy'; im.src = u; strip.appendChild(im); }
  };
  const go = (d) => {
    load();
    const at = Math.round(strip.scrollLeft / strip.clientWidth);
    const to = (at + d + more.length + 1) % (more.length + 1);
    strip.scrollTo({ left: to * strip.clientWidth, behavior: 'smooth' });
  };
  w.querySelector('.prev').addEventListener('click', () => go(-1));
  w.querySelector('.next').addEventListener('click', () => go(1));
  w.addEventListener('mouseenter', load, { once: true });
  strip.addEventListener('touchstart', load, { once: true, passive: true });
  strip.addEventListener('scroll', () => {
    counter.textContent = (Math.round(strip.scrollLeft / strip.clientWidth) + 1) + '/' + (more.length + 1);
  }, { passive: true });
});
const sel = document.getElementById('filter');
const slider = document.getElementById('maxPrice');
const sliderOut = document.getElementById('maxPriceOut');
const areaBoxes = [...document.querySelectorAll('#areas input')];
const favOnly = document.getElementById('favOnly');
// Shortlist and hidden marks: { "<listing id>": { s: 'sl' | 'hid' | '', t: <when set> } }.
// Kept in this browser (localStorage) and, when sync is set up, in marks.json on the "marks"
// branch of the map's GitHub repo, so every device with the sync token shares them.
// Merging takes the most recent change per listing.
const SYNC_REPO = ${json(CONFIG.site?.repo || '')};
const slOnly = document.getElementById('slOnly');
const showHidden = document.getElementById('showHidden');
const sortSel = document.getElementById('sortBy');
const minSizeSel = document.getElementById('minSize');
const minLeaseSel = document.getElementById('minLease');
const knownOnly = document.getElementById('knownOnly');
const noAuction = document.getElementById('noAuction');
let MARKS = {};
try { MARKS = JSON.parse(localStorage.getItem('flatMarks') || '{}') || {}; } catch {}
try {
  for (const [k, st] of [['flatShortlist', 'sl'], ['flatHidden', 'hid']]) {
    for (const id of JSON.parse(localStorage.getItem(k) || '[]')) if (!MARKS[id]) MARKS[id] = { s: st, t: 1 };
    localStorage.removeItem(k);
  }
} catch {}
const keysOf = (card) => card.dataset.keys.split('|');
const has = (st, card) => keysOf(card).some((k) => MARKS[k] && MARKS[k].s === st);
const saveLocal = () => { try { localStorage.setItem('flatMarks', JSON.stringify(MARKS)); } catch {} };
function mark(st, card) {
  const on = has(st, card);
  const t = Date.now();
  for (const k of keysOf(card)) if (MARKS[k]) MARKS[k] = { s: '', t };
  if (!on) MARKS[keysOf(card)[0]] = { s: st, t };
  saveLocal();
  apply();
  queueSync();
}
// A shortlisted flat can carry a viewing status (v) and a note (n); they sync with the mark.
const slKey = (card) => keysOf(card).find((k) => MARKS[k] && MARKS[k].s === 'sl');
document.querySelectorAll('article').forEach((card) => {
  card.querySelector('.slb').addEventListener('click', () => mark('sl', card));
  card.querySelector('.hideb').addEventListener('click', () => mark('hid', card));
  const stat = card.querySelector('.stat');
  const note = card.querySelector('.note');
  const saveTrack = () => {
    const k = slKey(card);
    if (!k) return;
    MARKS[k] = { s: 'sl', t: Date.now(), v: stat.value, n: note.value.trim() };
    saveLocal();
    queueSync();
  };
  stat.addEventListener('change', saveTrack);
  note.addEventListener('change', saveTrack);
});

const syncBtn = document.getElementById('syncBtn');
let syncToken = '';
try { syncToken = localStorage.getItem('flatSyncToken') || ''; } catch {}
let remoteSha = null;
let syncTimer = null;
let syncBusy = false;
let syncAgain = false;
let syncFailed = false; // last sync failed: tapping the button then offers to replace the token
const syncStatus = (txt) => { if (syncBtn) syncBtn.textContent = txt; };
const marksApi = (method, body) =>
  fetch('https://api.github.com/repos/' + SYNC_REPO + '/contents/marks.json' + (method === 'GET' ? '?ref=marks&t=' + Date.now() : ''), {
    method,
    cache: 'no-store',
    headers: { Authorization: 'Bearer ' + syncToken, Accept: 'application/vnd.github+json' },
    body: body ? JSON.stringify(body) : undefined,
  });
const apiError = (res) => new Error(res.status === 401 || res.status === 403 ? 'token expired or not accepted, tap to replace it' : res.status === 404 ? 'token cannot see the repo' : 'GitHub error ' + res.status);
// Returns { changed: this browser learned something, ahead: this browser has something newer }.
function mergeMarks(remote) {
  let changed = false;
  let ahead = false;
  for (const [k, r] of Object.entries(remote)) {
    if (!r || typeof r.t !== 'number') continue;
    if (!MARKS[k] || r.t > MARKS[k].t) {
      MARKS[k] = { s: r.s || '', t: r.t };
      if (r.v) MARKS[k].v = String(r.v).slice(0, 20);
      if (r.n) MARKS[k].n = String(r.n).slice(0, 200);
      changed = true;
    }
  }
  for (const [k, l] of Object.entries(MARKS)) if (!remote[k] || l.t > remote[k].t) ahead = true;
  return { changed, ahead };
}
async function pullMarks() {
  const res = await marksApi('GET');
  if (!res.ok) throw apiError(res);
  const j = await res.json();
  remoteSha = j.sha;
  return mergeMarks(JSON.parse(atob(j.content.split(String.fromCharCode(10)).join(''))) || {});
}
async function pushMarks() {
  // Forget "unmarked" records after 30 days so the file stays small.
  const cutoff = Date.now() - 30 * 864e5;
  for (const [k, v] of Object.entries(MARKS)) if (!v.s && v.t < cutoff) delete MARKS[k];
  const res = await marksApi('PUT', { message: 'Update shortlist', branch: 'marks', content: btoa(JSON.stringify(MARKS)), sha: remoteSha });
  if (res.status === 409 || res.status === 422) return false; // another device saved first: pull and retry
  if (!res.ok) throw apiError(res);
  remoteSha = (await res.json()).content.sha;
  return true;
}
async function syncMarks() {
  if (!syncToken || !SYNC_REPO) return;
  if (syncBusy) { syncAgain = true; return; }
  syncBusy = true;
  syncStatus('Syncing…');
  try {
    for (let i = 0; i < 4; i++) {
      const m = await pullMarks();
      if (m.changed) { saveLocal(); apply(); }
      if (!m.ahead || (await pushMarks())) break;
    }
    syncStatus('Sync on ✓');
    syncFailed = false;
  } catch (e) {
    syncStatus('Sync problem: ' + e.message);
    syncFailed = true;
  }
  syncBusy = false;
  if (syncAgain) { syncAgain = false; syncMarks(); }
}
const queueSync = () => { clearTimeout(syncTimer); syncTimer = setTimeout(syncMarks, 1200); };
if (syncBtn) {
  syncStatus(syncToken ? 'Sync on' : 'Sync off: set up');
  syncBtn.addEventListener('click', () => {
    if (syncToken && !syncFailed) {
      if (!confirm('Shortlist sync is on for this device. Turn it off here? (Your marks stay on this device.)')) { syncMarks(); return; }
      syncToken = '';
    } else {
      const v = prompt('Paste the GitHub sync token for your flat-map repo. It is stored only in this browser.', '');
      if (!v || !v.trim()) return;
      syncToken = v.trim();
    }
    try { syncToken ? localStorage.setItem('flatSyncToken', syncToken) : localStorage.removeItem('flatSyncToken'); } catch {}
    if (syncToken) syncMarks(); else syncStatus('Sync off: set up');
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncMarks(); });
}
function apply() {
  const v = sel.value;
  const max = Number(slider.value);
  sliderOut.textContent = '£' + max.toLocaleString('en-GB');
  // Areas are stored as the ones turned OFF, so an area added later starts switched on.
  const off = areaBoxes.filter((b) => !b.checked).map((b) => b.value);
  for (const [name, poly] of Object.entries(outlines)) {
    poly.setStyle(off.includes(name) ? { opacity: 0.25, fillOpacity: 0 } : { opacity: 1, fillOpacity: 0.05 });
  }
  let shown = 0;
  let slN = 0;
  let todo = 0;
  let hidN = 0;
  const minSize = minSizeSel ? Number(minSizeSel.value) : 0;
  const minLease = minLeaseSel ? Number(minLeaseSel.value) : 0;
  const strict = !!(knownOnly && knownOnly.checked);
  const noAuc = !!(noAuction && noAuction.checked);
  document.querySelectorAll('article').forEach((card) => {
    const f = card.dataset.f;
    const isSl = has('sl', card);
    const isHid = has('hid', card);
    // Size and lease limits. A flat that doesn't state the figure passes unless "hide not stated"
    // is ticked; freehold and share of freehold always pass the lease limit.
    const sq = Number(card.dataset.sqft) || 0;
    const lease = Number(card.dataset.lease) || 0;
    const sizeOk = sq ? sq >= minSize : !(strict && minSize);
    const leaseOk = f === 'f-yes' || (lease ? lease >= minLease : !(strict && minLease));
    const extra = sizeOk && leaseOk && !(noAuc && card.dataset.auc === '1');
    const stat = card.querySelector('.stat');
    const note = card.querySelector('.note');
    const rec = isSl ? MARKS[slKey(card)] || {} : {};
    stat.value = rec.v || '';
    if (document.activeElement !== note) note.value = rec.n || '';
    slN += isSl; hidN += isHid;
    card.classList.toggle('sl', isSl);
    card.classList.toggle('hid', isHid);
    card.querySelector('.slb').textContent = isSl ? '♥ Shortlisted' : '♡ Shortlist';
    card.querySelector('.hideb').textContent = isHid ? 'Unhide' : 'Hide';
    const okMarks = !(slOnly.checked && !isSl) && !(isHid && !showHidden.checked);
    const base = Number(card.dataset.pcm) <= max && !off.includes(card.dataset.area) && !(favOnly && favOnly.checked && card.dataset.fav !== '1') &&
      (v === 'all' || (v === 'yes' ? f === 'f-yes' : f !== 'f-no')) && extra;
    const ok = okMarks && base;
    // Not yet answered yes or no, and inside the current price / area / agent filters.
    card.dataset.todo = base && !isSl && !isHid ? '1' : '';
    todo += card.dataset.todo === '1';
    card.classList.toggle('hidden', !ok);
    const m = markers[card.dataset.i];
    if (m && map) ok ? m.addTo(map) : m.remove();
    if (m && ok) m.getElement()?.firstChild?.classList.toggle('sl', isSl);
    shown += ok;
  });
  document.getElementById('count').textContent = shown + ' shown';
  document.getElementById('slCount').textContent = slN;
  document.getElementById('revCount').textContent = todo;
  document.getElementById('hidCount').textContent = hidN;
  try {
    localStorage.setItem('flatFilter', v);
    localStorage.setItem('flatMaxPrice', max);
    localStorage.setItem('flatAreasOff', JSON.stringify(off));
    if (favOnly) localStorage.setItem('flatFavOnly', favOnly.checked ? '1' : '');
    if (sortSel) {
      localStorage.setItem('flatSort', sortSel.value);
      localStorage.setItem('flatMinSize', minSize);
      localStorage.setItem('flatMinLease', minLease);
      localStorage.setItem('flatKnownOnly', strict ? '1' : '');
      localStorage.setItem('flatNoAuction', noAuc ? '1' : '');
    }
  } catch {}
}
// Re-orders the cards (and so the review queue). Flats missing the figure being sorted on go last.
function sortCards() {
  if (!sortSel) return;
  const how = sortSel.value;
  const num = (card, name) => Number(card.dataset[name]) || 0;
  const ppsf = (card) => (num(card, 'sqft') ? num(card, 'pcm') / num(card, 'sqft') : Infinity);
  const leaseOf = (card) => (card.dataset.f === 'f-yes' ? 9999 : num(card, 'lease'));
  const by = {
    priceAsc: (a, b) => num(a, 'pcm') - num(b, 'pcm'),
    priceDesc: (a, b) => num(b, 'pcm') - num(a, 'pcm'),
    ppsf: (a, b) => ppsf(a) - ppsf(b),
    size: (a, b) => num(b, 'sqft') - num(a, 'sqft'),
    lease: (a, b) => leaseOf(b) - leaseOf(a),
    newest: (a, b) => num(b, 'listed') - num(a, 'listed'),
  }[how];
  const list = document.querySelector('main');
  [...list.querySelectorAll('article')]
    .sort((a, b) => (by ? by(a, b) : 0) || num(a, 'i') - num(b, 'i'))
    .forEach((card) => list.appendChild(card));
}
try {
  sel.value = localStorage.getItem('flatFilter') || 'all';
  if (!sel.value) sel.value = 'all';
  const savedMax = Number(localStorage.getItem('flatMaxPrice'));
  if (savedMax) slider.value = Math.min(Math.max(savedMax, Number(slider.min)), Number(slider.max));
  if (favOnly) favOnly.checked = localStorage.getItem('flatFavOnly') === '1';
  const savedOff = JSON.parse(localStorage.getItem('flatAreasOff') || '[]');
  for (const b of areaBoxes) b.checked = !savedOff.includes(b.value);
  if (sortSel) {
    sortSel.value = localStorage.getItem('flatSort') || '';
    if (!sortSel.value) sortSel.value = '';
    minSizeSel.value = localStorage.getItem('flatMinSize') || '0';
    if (!minSizeSel.value) minSizeSel.value = '0';
    minLeaseSel.value = localStorage.getItem('flatMinLease') || '0';
    if (!minLeaseSel.value) minLeaseSel.value = '0';
    knownOnly.checked = localStorage.getItem('flatKnownOnly') === '1';
    noAuction.checked = localStorage.getItem('flatNoAuction') === '1';
  }
} catch {}
if (sortSel) {
  sortSel.addEventListener('change', () => { sortCards(); apply(); });
  for (const el of [minSizeSel, minLeaseSel, knownOnly, noAuction]) el.addEventListener('change', apply);
  sortCards();
}
sel.addEventListener('change', apply);
slider.addEventListener('input', apply);
areaBoxes.forEach((b) => b.addEventListener('change', apply));
if (favOnly) favOnly.addEventListener('change', apply);
slOnly.addEventListener('change', apply);
if (syncBtn) syncMarks();
showHidden.addEventListener('change', apply);
// Review mode: one undecided flat at a time. Right / Yes shortlists it, left / No hides it.
const rev = document.getElementById('rev');
const revCard = document.getElementById('revCard');
let revQueue = [];
let revHistory = [];
let revImgs = [];
let revPhoto = 0;
let revFp = [];
let revPin = null;
let revMode = 'photo';
let revMapDiv = null;
let revLeaf = null;
let revMarker = null;
// The top of the review card shows the photos, the floorplan or a map of where the flat is.
function revView(mode) {
  const box = revCard.querySelector('.revphoto');
  if (!box) return;
  revMode = mode;
  box.querySelector('.revimg').classList.toggle('hidden', mode !== 'photo');
  box.querySelector('.revdots').classList.toggle('hidden', mode !== 'photo');
  box.querySelector('.revplan').classList.toggle('hidden', mode !== 'plan');
  box.querySelector('.revmap').classList.toggle('hidden', mode !== 'map');
  box.querySelectorAll('.revtabs button').forEach((b) => b.classList.toggle('on', b.dataset.t === mode));
  if (mode === 'plan') box.querySelector('.revplan').src = revFp[0];
  if (mode === 'map' && window.L && revPin) {
    if (!revMapDiv) {
      revMapDiv = document.createElement('div');
      revMapDiv.style.cssText = 'position:absolute;inset:0';
      revLeaf = L.map(revMapDiv);
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 19,
        attribution: 'Tiles &copy; Esri, HERE, Garmin, &copy; OpenStreetMap contributors',
      }).addTo(revLeaf);
      for (const a of AREAS) L.polygon(a.polygon, { color: css('--area'), weight: 2, dashArray: '6 6', fillOpacity: 0.04, interactive: false }).addTo(revLeaf);
      revMarker = L.circleMarker([0, 0], { radius: 9, color: '#fff', weight: 3, fillColor: '#c2255c', fillOpacity: 1 }).addTo(revLeaf);
    }
    box.querySelector('.revmap').appendChild(revMapDiv);
    revLeaf.invalidateSize();
    revLeaf.setView([revPin.lat, revPin.lng], 15, { animate: false });
    revMarker.setLatLng([revPin.lat, revPin.lng]);
  }
}
function revPaint() {
  const img = revCard.querySelector('.revphoto img');
  if (!img) return;
  if (revImgs.length) img.src = revImgs[revPhoto];
  revCard.querySelector('.revdots').innerHTML =
    revImgs.length > 1 ? revImgs.map((u, i) => '<i' + (i === revPhoto ? ' class="on"' : '') + '></i>').join('') : '';
}
function revShow() {
  const card = revQueue[0];
  document.getElementById('revProg').textContent = revQueue.length + ' to review';
  revCard.style.transform = '';
  if (!card) {
    revCard.innerHTML = '<div class="revdone"><h2>All reviewed</h2><p>Nothing left to decide with the current filters. New flats will show up here as they are found.</p></div>';
    return;
  }
  const first = card.querySelector('img');
  const strip = card.querySelector('.photos');
  revImgs = first ? [first.getAttribute('src')].concat(strip ? JSON.parse(strip.dataset.more || '[]') : []) : [];
  revPhoto = 0;
  revFp = JSON.parse(card.dataset.fp || '[]');
  revPin = PINS[card.dataset.i];
  const mapOk = !!(window.L && revPin && Number.isFinite(revPin.lat) && Number.isFinite(revPin.lng));
  revCard.innerHTML = '<div class="revphoto"><img class="revimg" alt=""><img class="revplan hidden" alt="Floorplan"><div class="revmap hidden"></div><div class="revdots"></div><span class="revstamp yes">YES</span><span class="revstamp no">NO</span><a class="revlink" target="_blank" rel="noopener"></a>' +
    '<div class="revtabs"><button type="button" data-t="photo" class="on">Photos</button>' +
    '<button type="button" data-t="plan"' + (revFp.length ? '>Floorplan' : ' disabled>No floorplan') + '</button>' +
    '<button type="button" data-t="map"' + (mapOk ? '' : ' disabled') + '>Map</button></div></div>';
  revMode = 'photo';
  const open = revCard.querySelector('.revlink');
  if (revPin && revPin.url) { open.href = revPin.url; open.textContent = 'Open on ' + revPin.source + ' ↗'; } else open.remove();
  const body = card.querySelector('.body').cloneNode(true);
  body.querySelector('.acts').remove();
  body.querySelector('.track').remove();
  revCard.appendChild(body);
  revPaint();
}
function revDecide(st) {
  const card = revQueue.shift();
  if (!card) return;
  revHistory.push({ card, st });
  if (st) mark(st, card); else revQueue.push(card);
  revShow();
}
function revUndo() {
  const h = revHistory.pop();
  if (!h) return;
  if (h.st) mark(h.st, h.card); // marking again removes the mark
  const i = revQueue.indexOf(h.card);
  if (i >= 0) revQueue.splice(i, 1);
  revQueue.unshift(h.card);
  revShow();
}
function revClose() { rev.classList.add('hidden'); document.body.style.overflow = ''; }
document.getElementById('revOpen').addEventListener('click', () => {
  revQueue = [...document.querySelectorAll('article')].filter((c) => c.dataset.todo === '1');
  revHistory = [];
  rev.classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  revShow();
});
document.getElementById('revClose').addEventListener('click', revClose);
revCard.addEventListener('click', (e) => {
  const tab = e.target.closest('.revtabs button');
  if (tab && !tab.disabled) revView(tab.dataset.t);
});
document.getElementById('revYes').addEventListener('click', () => revDecide('sl'));
document.getElementById('revNo').addEventListener('click', () => revDecide('hid'));
document.getElementById('revSkip').addEventListener('click', () => revDecide(''));
document.getElementById('revUndo').addEventListener('click', revUndo);
document.addEventListener('keydown', (e) => {
  if (rev.classList.contains('hidden')) return;
  if (e.key === 'ArrowRight') revDecide('sl');
  else if (e.key === 'ArrowLeft') revDecide('hid');
  else if (e.key === 'ArrowDown') revDecide('');
  else if (e.key === 'ArrowUp' || e.key === ' ') { if (revImgs.length > 1) { revPhoto = (revPhoto + 1) % revImgs.length; revPaint(); } }
  else if (e.key === 'Backspace' || e.key === 'z') revUndo();
  else if (e.key === 'f') { if (revFp.length) revView(revMode === 'plan' ? 'photo' : 'plan'); }
  else if (e.key === 'm') revView(revMode === 'map' ? 'photo' : 'map');
  else if (e.key === 'p') revView('photo');
  else if (e.key === 'o' || e.key === 'Enter') { if (revPin && revPin.url) window.open(revPin.url, '_blank', 'noopener'); }
  else if (e.key === 'Escape') revClose();
  else return;
  e.preventDefault();
});
let revDrag = null;
const revStamps = (dx) => {
  const y = revCard.querySelector('.revstamp.yes');
  const n = revCard.querySelector('.revstamp.no');
  if (y) y.style.opacity = Math.max(0, Math.min(1, dx / 90));
  if (n) n.style.opacity = Math.max(0, Math.min(1, -dx / 90));
};
revCard.addEventListener('pointerdown', (e) => {
  // The map pans with a drag and the tabs are buttons, so neither starts a swipe.
  if (e.target.closest('a') || e.target.closest('.revmap') || e.target.closest('.revtabs') || !revQueue.length) return;
  revDrag = { x: e.clientX, dx: 0, moved: false, onPhoto: !!e.target.closest('.revphoto') };
  try { revCard.setPointerCapture(e.pointerId); } catch {}
});
revCard.addEventListener('pointermove', (e) => {
  if (!revDrag) return;
  revDrag.dx = e.clientX - revDrag.x;
  if (Math.abs(revDrag.dx) > 8) revDrag.moved = true;
  if (revDrag.moved) {
    revCard.style.transform = 'translateX(' + revDrag.dx + 'px) rotate(' + (revDrag.dx / 25) + 'deg)';
    revStamps(revDrag.dx);
  }
});
const revEnd = (e) => {
  const d = revDrag;
  revDrag = null;
  if (!d) return;
  revCard.style.transform = '';
  revStamps(0);
  if (e.type === 'pointercancel') return;
  if (d.moved && Math.abs(d.dx) > 100) revDecide(d.dx > 0 ? 'sl' : 'hid');
  else if (!d.moved && d.onPhoto && revMode === 'plan') window.open(revFp[0], '_blank', 'noopener');
  else if (!d.moved && d.onPhoto && revMode === 'photo' && revImgs.length > 1) {
    const r = revCard.getBoundingClientRect();
    revPhoto = (revPhoto + (e.clientX > r.left + r.width / 2 ? 1 : -1) + revImgs.length) % revImgs.length;
    revPaint();
  }
};
revCard.addEventListener('pointerup', revEnd);
revCard.addEventListener('pointercancel', revEnd);
document.getElementById('allAreas').addEventListener('click', () => { areaBoxes.forEach((b) => { b.checked = true; }); apply(); });
apply();
</script>
</body></html>`;
  writeFileSync(DIGEST_FILE, html);
}

function macNotify(title, message) {
  if (!CONFIG.notifyMac) return;
  const script = `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)} sound name "Glass"`;
  execFile('osascript', ['-e', script], () => {});
}

// Sends a Telegram message (as a photo with caption when there's an image).
async function telegram(text, image) {
  // On GitHub (see cloud/) the token comes from the repo's secrets, never from a file.
  const botToken = process.env.TELEGRAM_BOT_TOKEN || CONFIG.telegram?.botToken;
  const chatId = process.env.TELEGRAM_CHAT_ID || CONFIG.telegram?.chatId;
  if (!botToken || !chatId) return;
  const send = async (method, body) => {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, ...body }),
    });
    return res.json();
  };
  try {
    if (image) {
      const r = await send('sendPhoto', { photo: image, caption: text });
      if (r.ok) return;
    }
    const r = await send('sendMessage', { text });
    if (!r.ok) log(`Telegram failed: ${r.description}`);
  } catch (e) {
    log(`Telegram failed: ${e.message}`);
  }
}

// Uploads the map page to GitHub Pages (config.site.repo) so the link works from anywhere.
// The upload repo keeps a single commit, replaced on every run, so it never grows.
function run(cmd, args) {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { cwd: SITE_DIR, timeout: 120000 }, (e, out, err) =>
      e ? reject(new Error(`${cmd} ${args[0]}: ${(err || e.message).trim()}`)) : resolve(out)));
}

async function publishMap() {
  const repo = CONFIG.site?.repo;
  if (!repo) return;
  try {
    rmSync(SITE_DIR, { recursive: true, force: true });
    mkdirSync(SITE_DIR);
    copyFileSync(DIGEST_FILE, join(SITE_DIR, 'index.html'));
    writeFileSync(join(SITE_DIR, '.nojekyll'), '');
    await run('git', ['init', '-q', '-b', 'main']);
    await run('git', ['add', '-A']);
    await run('git', ['-c', 'user.name=Flat bot', '-c', 'user.email=flat-bot@users.noreply.github.com',
      'commit', '-q', '-m', 'Update flat map']);
    // On the Mac, git signs in through the gh credential helper. On GitHub's servers the job's
    // own token is used, and a Pages rebuild is requested in case the push alone doesn't start one.
    const token = process.env.GITHUB_TOKEN;
    const remote = token ? `https://x-access-token:${token}@github.com/${repo}.git` : `https://github.com/${repo}.git`;
    try {
      await run('git', ['push', '-q', '--force', remote, 'main']);
    } catch (e) {
      throw new Error(token ? e.message.split(token).join('***') : e.message);
    }
    if (token) {
      await fetch(`https://api.github.com/repos/${repo}/pages/builds`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'london-flat-bot' },
      }).catch(() => {});
    }
    return true;
  } catch (e) {
    log(`Map upload failed: ${e.message}`);
    return false;
  }
}

// ---------------------------------------------------------------- main

async function main() {
  if (process.argv.includes('--test-notify')) {
    macNotify('Flat bot', 'Test notification: alerts are working.');
    await telegram('Flat bot test: alerts are working.');
    return;
  }
  if (process.argv.includes('--publish')) {
    // Re-upload the current map page without searching (used by pages-setup.sh).
    if (!existsSync(DIGEST_FILE)) return console.error('No digest.html yet: run "node bot.mjs" first.');
    if (!CONFIG.site?.repo) return console.error('No "site" in config.json: run ./pages-setup.sh first.');
    if (!(await publishMap())) process.exitCode = 1;
    return;
  }

  const ranAt = Date.now();
  const raw = [];
  const counts = {}; // listings returned by each site this run
  for (const [name, fn] of [['Rightmove', rightmove], ['OnTheMarket', onthemarket], ...(BUY ? [] : [['OpenRent', openrent]])]) {
    counts[name] = 0;
    try {
      const got = await fn();
      log(`${name}: ${got.length} raw listings`);
      counts[name] = got.length;
      raw.push(...got);
    } catch (e) {
      log(`${name} failed: ${e.stack || e.message}`);
    }
  }
  const allUp = Object.values(counts).every((n) => n > 0);
  const anyUp = Object.values(counts).some((n) => n > 0);

  // Drop exact repeats (one flat found via two overlapping regions), then filter and merge.
  const unique = [...new Map(raw.map((l) => [key(l), l])).values()];
  const firstRun = !existsSync(STATE_FILE);
  const seen = firstRun ? {} : JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  const candidates = unique.filter(keep);
  await openrentDetails(candidates, seen);
  const matches = mergeDuplicates(candidates.filter(postcodeOk)).filter(furnishOk);

  // Areas added to config.json since the last run: their current listings are saved quietly
  // (like a first run) instead of each arriving as a "new flat" alert.
  const knownAreas = new Set(seen._areas || Object.keys(CONFIG.areas));
  const addedAreas = firstRun ? [] : Object.keys(CONFIG.areas).filter((a) => !knownAreas.has(a));
  if (addedAreas.length) log(`new areas, saving their current listings without alerts: ${addedAreas.join(', ')}`);
  seen._areas = Object.keys(CONFIG.areas);

  // Extra Telegram messages that aren't about one new listing (site problems, shortlisted flats going).
  const notices = [];

  // Tell the person when one site keeps returning nothing while another works: that means its
  // page layout changed, not that the network is down (when everything is empty, say nothing).
  seen._health ||= {};
  for (const [name, n] of Object.entries(counts)) {
    const h = (seen._health[name] ||= { zero: 0, told: false });
    if (n > 0) {
      if (h.told) notices.push(`${name} is returning listings again.`);
      h.zero = 0;
      h.told = false;
    } else if (anyUp) {
      h.zero++;
      if (h.zero >= 3 && !h.told) {
        h.told = true;
        notices.push(`⚠️ ${name} has returned no listings for ${h.zero} checks in a row. Its page layout has probably changed, so flats listed only there are being missed. Ask Claude to fix the ${name} parser in the flat bot.`);
      }
    }
  }

  // What you marked on the map: hidden flats never alert, shortlisted ones are flagged.
  const marks = await readMarks();
  const markOf = (keys) => keys.map((k) => marks?.[k]?.s).find(Boolean) || '';

  const fresh = [];
  for (const l of matches) {
    const keys = [key(l), ...(l.alsoOn || []).map((a) => a.key)];
    const prev = keys.map((k) => seen[k]).find(Boolean);
    l.mark = markOf(keys);
    const muted = l.mark === 'hid';
    if (!prev) {
      const quiet = firstRun || addedAreas.includes(l.area);
      l.isNew = !quiet;
      if (!quiet && !muted) fresh.push(l);
    } else if (l.pcm < prev.pcm) {
      l.dropFrom = prev.pcm;
      if (!muted) fresh.push(l);
    } else if (keys.some((k) => seen[k]?.gone) && l.mark === 'sl') {
      // A shortlisted flat that was reported as gone has come back.
      l.backOn = true;
      fresh.push(l);
    }
    for (const k of keys) {
      seen[k] = {
        first: prev?.first || new Date(ranAt).toISOString(),
        pcm: l.pcm,
        last: new Date(ranAt).toISOString(),
        // Enough to describe the flat in a message after it has left the search.
        ti: l.title,
        a: l.address,
        u: l.url,
        ...(keys.length > 1 ? { g: keys } : {}),
        ...(l.source === 'OpenRent' && l.address ? { href: new URL(l.url).pathname } : {}),
        ...(prev?.det ? { det: prev.det } : {}),
      };
    }
  }

  // Shortlisted flats that have left the search (sold, under offer, withdrawn or re-priced out of
  // range). Only counted when every site answered, and only reported after 3 checks in a row, so
  // a site hiccup doesn't raise a false alarm.
  if (marks && !firstRun && allUp) {
    const present = new Set(matches.flatMap((l) => [key(l), ...(l.alsoOn || []).map((a) => a.key)]));
    for (const [k, m] of Object.entries(marks)) {
      const rec = seen[k];
      if (m?.s !== 'sl' || !rec || typeof rec !== 'object' || rec.gone) continue;
      if ([k, ...(rec.g || [])].some((x) => present.has(x))) continue;
      rec.missing = (rec.missing || 0) + 1;
      if (rec.missing >= 3) {
        rec.gone = new Date(ranAt).toISOString();
        notices.push(`♥ A shortlisted flat has left your search (sold, under offer, withdrawn or re-priced)\n${[rec.ti, rec.pcm ? `last seen at ${money(rec.pcm)}${PER}` : ''].filter(Boolean).join(', ')}\n${rec.a || ''}\n${rec.u || ''}`.trim());
      }
    }
  }

  matches.sort((a, b) =>
    (b.isNew || b.dropFrom ? 1 : 0) - (a.isNew || a.dropFrom ? 1 : 0) ||
    (b.fav ? 1 : 0) - (a.fav ? 1 : 0) ||
    furnishRank(a) - furnishRank(b) ||
    String(b.listed || seen[key(b)]?.first || '').localeCompare(String(a.listed || seen[key(a)]?.first || '')),
  );

  fresh.sort((a, b) => furnishRank(a) - furnishRank(b));
  const furnishedCount = matches.filter((l) => chipClass(l) === 'f-yes').length;
  log(`${matches.length} matches (${furnishedCount} ${GOOD_WORD}), ${fresh.length} new or reduced${firstRun ? ' (first run: baseline saved)' : ''}`);

  if (DRY) {
    for (const l of matches) {
      const also = (l.alsoOn || []).map((a) => a.source).join(',');
      console.log(`${money(l.pcm).padStart(8)}  ${l.area.padEnd(16)} ${(l.source + (also ? '+' + also : '')).padEnd(22)} ${chipLabel(l).padEnd(25)} ${l.fav ? '★ ' : ''}${l.title} | ${l.address}  ${l.url}`);
    }
    const kw = unique.filter((l) => l.pcm <= MAX_PRICE && l.pcm >= MIN_PRICE && bedsOk(l) && !l.shared && areaFor(l) && EXCLUDE.test(`${l.title} ${l.summary}`) && !EXCLUDE.test(l.title));
    if (kw.length) console.log(`\nDropped by keyword in description only: ${kw.map((l) => `${l.address} — "${(`${l.summary}`.match(EXCLUDE) || [])[0]}"`).join('; ')}`);
    const dropped = candidates.filter((l) => !postcodeOk(l));
    if (dropped.length) console.log(`\nDropped by postcode: ${dropped.map((l) => `${l.address} [${l.postcode}]`).join('; ')}`);
    return;
  }

  await addDetails(matches, seen);
  writeFileSync(STATE_FILE, JSON.stringify(seen, null, 1));
  writeDigest(matches, ranAt);
  writeFileSync(STATUS_FILE, JSON.stringify({ ranAt, matches: matches.length, furnished: furnishedCount, fresh: fresh.length }) + '\n');
  await publishMap();

  if (firstRun) {
    macNotify('Flat bot is running', `${matches.length} ${BEDS_LABEL}s under ${money(MAX_PRICE)} right now. I'll alert you to new ones.`);
  } else if (fresh.length) {
    const first = fresh[0];
    macNotify(
      `${fresh.length} new flat${fresh.length > 1 ? 's' : ''} found`,
      `${money(first.pcm)}${PER} · ${first.area} · ${chipLabel(first)} · ${first.address}${fresh.length > 1 ? ` (+${fresh.length - 1} more)` : ''}`,
    );
    for (const l of fresh) {
      const what = l.backOn ? 'Back in your search' : l.dropFrom ? `Price drop (was ${money(l.dropFrom)})` : 'New';
      const facts = [l.sqft ? `${l.sqft.toLocaleString('en-GB')} sq ft` : '', l.lease ? `${l.lease} yr lease` : '', l.sc ? `service charge ${money(l.sc)}/yr` : ''].filter(Boolean).join(' · ');
      await telegram(`${l.mark === 'sl' ? '♥ On your shortlist\n' : ''}${l.fav ? `⭐ ${l.agent}\n` : ''}${what}: ${money(l.pcm)}${PER}, ${l.title}, ${chipLabel(l)}${facts ? `\n${facts}` : ''}\n${l.address} (${l.area})\n${l.url}`, l.image);
    }
  }
  for (const text of notices) await telegram(text);
}

main().catch((e) => {
  log(`fatal: ${e.stack || e.message}`);
  process.exit(1);
});
