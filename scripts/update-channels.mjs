// Ambil playlist dari iptv-org, tes setiap stream, simpan yang hidup ke channels.json
// Jalankan: node scripts/update-channels.mjs
// Butuh Node 18+ (fetch bawaan). Tanpa library tambahan.

import { writeFile, readFile } from 'node:fs/promises';

const SOURCE = process.env.PLAYLIST_URL || 'https://iptv-org.github.io/iptv/countries/id.m3u';
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 10000);
const CONCURRENCY = Number(process.env.CONCURRENCY || 20);
const OUT_DIR = process.env.OUT_DIR || '.';
// Channel luar negeri pilihan: dicari di playlist lengkap iptv-org
const INTL_LIST = process.env.INTL_LIST || 'international.json';
const INTL_SOURCE = process.env.INTL_SOURCE || 'https://iptv-org.github.io/iptv/index.m3u';
const INTL_MAX_CANDIDATES = 5; // stream yang dites per channel
const INTL_CATEGORY_BASE = process.env.INTL_CATEGORY_BASE || 'https://iptv-org.github.io/iptv/categories/';
const cleanName = n => n.replace(/\s*\([^)]*\)|\s*\[[^\]]*\]/g, '').trim();
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Origin palsu untuk memancing header CORS dari server stream
const ORIGIN = process.env.CHECK_ORIGIN || 'https://example.github.io';

function parseM3U(text) {
  const out = [];
  let info = null, opts = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const attrs = {};
      line.replace(/([\w-]+)="([^"]*)"/g, (_, k, v) => { attrs[k] = v; });
      const comma = line.indexOf(',', Math.max(line.lastIndexOf('"'), 0));
      info = {
        name: comma >= 0 ? line.slice(comma + 1).trim() : 'Tanpa nama',
        id: attrs['tvg-id'] || '',
        logo: attrs['tvg-logo'] || '',
        groups: (attrs['group-title'] || 'Lainnya').split(';').map(s => s.trim()).filter(Boolean),
      };
      opts = {};
    } else if (line.startsWith('#EXTVLCOPT:') && info) {
      const [k, ...v] = line.slice(11).split('=');
      opts[k.trim()] = v.join('=').trim();
    } else if (!line.startsWith('#') && info) {
      out.push({ ...info, url: line, userAgent: opts['http-user-agent'] || '', referrer: opts['http-referrer'] || '' });
      info = null;
    }
  }
  return out;
}

async function check(ch) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const started = Date.now();
  try {
    const headers = { Origin: ORIGIN };
    if (ch.userAgent) headers['User-Agent'] = ch.userAgent;
    if (ch.referrer) headers.Referer = ch.referrer;
    const res = await fetch(ch.url, { headers, signal: ctrl.signal, redirect: 'follow' });
    if (!res.ok) return { alive: false, reason: 'HTTP ' + res.status };
    const body = (await res.text()).slice(0, 2000);
    if (!body.includes('#EXTM3U')) return { alive: false, reason: 'bukan playlist HLS' };
    const acao = res.headers.get('access-control-allow-origin');
    return {
      alive: true,
      cors: acao === '*' || acao === ORIGIN,
      ms: Date.now() - started,
    };
  } catch (e) {
    return { alive: false, reason: e.name === 'AbortError' ? 'timeout' : (e.cause?.code || e.message) };
  } finally {
    clearTimeout(timer);
  }
}

async function pool(items, n, fn) {
  const results = new Array(items.length);
  let next = 0, done = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
      if (++done % 25 === 0 || done === items.length) console.log(`  dites ${done}/${items.length}`);
    }
  }));
  return results;
}

async function main() {
  console.log('Ambil playlist:', SOURCE);
  const res = await fetch(SOURCE);
  if (!res.ok) throw new Error('Gagal ambil playlist: HTTP ' + res.status);
  const all = parseM3U(await res.text());
  if (!all.length) throw new Error('Playlist kosong — channels.json lama dibiarkan');

  // Buang duplikat URL
  const seen = new Set();
  const unique = all.filter(c => !seen.has(c.url) && seen.add(c.url));
  console.log(`${all.length} channel, ${unique.length} URL unik. Mulai tes…`);

  const results = await pool(unique, CONCURRENCY, check);

  const channels = [], dead = [];
  unique.forEach((c, i) => {
    const r = results[i];
    const https = c.url.startsWith('https:');
    if (r.alive) {
      // Stream yang butuh User-Agent/Referer khusus tidak bisa diputar di browser
      const needsHeaders = !!(c.userAgent || c.referrer);
      channels.push({
        name: c.name, id: c.id, logo: c.logo, groups: c.groups, url: c.url,
        https, cors: r.cors, playable: https && r.cors && !needsHeaders,
      });
    } else {
      dead.push({ name: c.name, url: c.url, reason: r.reason });
    }
  });
  channels.sort((a, b) => (b.playable - a.playable) || a.name.localeCompare(b.name));

  if (!channels.length) throw new Error('Semua channel gagal dites — kemungkinan masalah jaringan, channels.json lama dibiarkan');

  const intl = await international(dead);
  channels.push(...intl.channels);

  const playable = channels.filter(c => c.playable).length;
  const data = {
    updated: new Date().toISOString(),
    source: SOURCE,
    total: unique.length,
    alive: channels.length,
    playable,
    international: intl.report,
    channels,
  };
  await writeFile(`${OUT_DIR}/channels.json`, JSON.stringify(data, null, 1) + '\n');
  await writeFile(`${OUT_DIR}/dead-links.json`, JSON.stringify({ updated: data.updated, count: dead.length, dead }, null, 1) + '\n');

  console.log(`Selesai: ${channels.length} hidup (${playable} bisa diputar di browser), ${dead.length} mati.`);
}

// Cari tiap channel pilihan di playlist lengkap, tes beberapa stream, pakai yang terbaik
async function international(dead) {
  const empty = { channels: [], report: null };
  let list, cfg;
  try {
    cfg = JSON.parse(await readFile(INTL_LIST, 'utf8'));
    list = cfg.channels || [];
  } catch {
    console.log(`(${INTL_LIST} tidak ada — channel internasional dilewati)`);
    return empty;
  }
  if (!list.length) return empty;

  console.log(`\nChannel internasional: ambil ${INTL_SOURCE}`);
  let all;
  try {
    const res = await fetch(INTL_SOURCE);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    all = parseM3U(await res.text());
  } catch (e) {
    console.log('  Gagal ambil playlist internasional (' + e.message + ') — dilewati');
    return empty;
  }

  // Kumpulkan kandidat per channel. Yang [Geo-blocked] / [Not 24/7] ditaruh paling belakang.
  const penalty = n => (/geo-blocked/i.test(n) ? 2 : 0) + (/not 24\/7/i.test(n) ? 1 : 0);
  const jobs = [];
  const picks = list.map((item, idx) => {
    let re;
    try { re = new RegExp(item.match || '^' + escapeRe(item.name), 'i'); } catch { re = null; }
    const seen = new Set();
    const cands = re ? all
      .filter(c => re.test(c.name) && !seen.has(c.url) && seen.add(c.url))
      .sort((a, b) => penalty(a.name) - penalty(b.name))
      .slice(0, INTL_MAX_CANDIDATES) : [];
    cands.forEach(c => jobs.push({ idx, c }));
    return { item, cands };
  });
  console.log(`  ${list.length} channel pilihan, ${jobs.length} stream kandidat. Mulai tes…`);
  const results = await pool(jobs, CONCURRENCY, j => check(j.c));

  const channels = [], missing = [], deadPicks = [];
  picks.forEach(({ item, cands }, idx) => {
    if (!cands.length) { missing.push(item.name); return; }
    const tested = jobs.map((j, k) => ({ ...j, r: results[k] })).filter(j => j.idx === idx);
    const score = t => {
      if (!t.r.alive) return -1;
      const https = t.c.url.startsWith('https:');
      const playable = https && t.r.cors && !(t.c.userAgent || t.c.referrer);
      return (playable ? 10 : 0) + (https ? 2 : 0) - penalty(t.c.name);
    };
    const best = tested.slice().sort((a, b) => score(b) - score(a))[0];
    if (!best || score(best) < 0) {
      deadPicks.push(item.name);
      dead.push({ name: item.name, url: cands[0].url, reason: 'internasional: semua stream gagal (' + (best?.r.reason || '-') + ')' });
      return;
    }
    const https = best.c.url.startsWith('https:');
    channels.push({
      name: item.name, id: 'intl:' + (best.c.id || item.name), logo: best.c.logo,
      groups: ['Internasional', item.group || 'Lainnya'], url: best.c.url,
      https, cors: best.r.cors, playable: https && best.r.cors && !(best.c.userAgent || best.c.referrer),
    });
  });

  // Isi otomatis dari kategori iptv-org kalau jumlahnya belum mencapai target
  const target = Number(cfg.target || 0);
  let autoAdded = 0;
  if (target > channels.length && Array.isArray(cfg.autoFill) && cfg.autoFill.length) {
    const usedUrls = new Set(jobs.map(j => j.c.url));
    const usedNames = new Set(channels.map(c => cleanName(c.name).toLowerCase()));
    picks.forEach(p => p.cands.forEach(c => usedNames.add(cleanName(c.name).toLowerCase())));
    console.log(`  Isi otomatis: butuh ${target - channels.length} channel lagi dari kategori…`);
    for (const cat of cfg.autoFill) {
      if (channels.length >= target) break;
      const max = Math.min(Number(cat.max || 5), target - channels.length);
      let catList;
      try {
        const res = await fetch(INTL_CATEGORY_BASE + encodeURIComponent(cat.category) + '.m3u');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        catList = parseM3U(await res.text());
      } catch (e) {
        console.log(`    ${cat.category}: gagal diambil (${e.message})`);
        continue;
      }
      const seenHere = new Set();
      const cands = catList.filter(c => {
        const key = cleanName(c.name).toLowerCase();
        const ok = !/\.id(@|$)/i.test(c.id) && penalty(c.name) === 0 && !c.userAgent && !c.referrer &&
          c.url.startsWith('https:') && !usedUrls.has(c.url) && !usedNames.has(key) && !seenHere.has(key);
        if (ok) seenHere.add(key);
        return ok;
      }).slice(0, max * 4);
      const res = await pool(cands, CONCURRENCY, check);
      let added = 0;
      cands.forEach((c, i) => {
        if (added >= max || !res[i].alive || !res[i].cors) return;
        usedUrls.add(c.url); usedNames.add(cleanName(c.name).toLowerCase());
        channels.push({
          name: cleanName(c.name) || c.name, id: 'intl:' + (c.id || c.name), logo: c.logo,
          groups: ['Internasional', cat.group || 'Lainnya'], url: c.url,
          https: true, cors: true, playable: true, auto: true,
        });
        added++;
      });
      autoAdded += added;
      console.log(`    ${cat.category}: +${added}`);
    }
  }

  const ok = channels.filter(c => c.playable).length;
  console.log(`  Internasional: ${channels.length} channel (${channels.length - autoAdded} dari daftar pilihan, ${autoAdded} isi otomatis), ${ok} bisa diputar di browser.`);
  if (missing.length) console.log('  Tidak ditemukan di playlist: ' + missing.join(', '));
  if (deadPicks.length) console.log('  Semua stream mati: ' + deadPicks.join(', '));
  return { channels, report: { picked: list.length, target, alive: channels.length, autoAdded, playable: ok, missing, dead: deadPicks } };
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
