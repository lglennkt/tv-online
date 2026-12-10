// Ambil playlist dari iptv-org, tes setiap stream, simpan yang hidup ke channels.json
// Jalankan: node scripts/update-channels.mjs
// Butuh Node 18+ (fetch bawaan). Tanpa library tambahan.

import { writeFile } from 'node:fs/promises';

const SOURCE = process.env.PLAYLIST_URL || 'https://iptv-org.github.io/iptv/countries/id.m3u';
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 10000);
const CONCURRENCY = Number(process.env.CONCURRENCY || 20);
const OUT_DIR = process.env.OUT_DIR || '.';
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

  const playable = channels.filter(c => c.playable).length;
  const data = {
    updated: new Date().toISOString(),
    source: SOURCE,
    total: unique.length,
    alive: channels.length,
    playable,
    channels,
  };
  await writeFile(`${OUT_DIR}/channels.json`, JSON.stringify(data, null, 1) + '\n');
  await writeFile(`${OUT_DIR}/dead-links.json`, JSON.stringify({ updated: data.updated, count: dead.length, dead }, null, 1) + '\n');

  console.log(`Selesai: ${channels.length} hidup (${playable} bisa diputar di browser), ${dead.length} mati.`);
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
