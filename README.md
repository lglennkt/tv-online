# TV Online

Web player TV online gratis. Daftar channel diambil dari [iptv-org](https://github.com/iptv-org/iptv) (hanya siaran yang tersedia publik), dites otomatis setiap hari, lalu disimpan ke `channels.json`.

## Isi repo

| File | Fungsi |
|---|---|
| `index.html` | Web player (hls.js), pencarian, kategori, favorit |
| `scripts/update-channels.mjs` | Ambil playlist, tes setiap stream, simpan yang hidup |
| `.github/workflows/update-channels.yml` | Jalankan script tiap hari jam 03:00 WIB |
| `official-channels.json` | Link ke situs live streaming resmi stasiun TV (dibuka di tab baru) |
| `international.json` | 100 channel luar negeri pilihan + aturan isi otomatis |
| `channels.json` | Dibuat otomatis: channel yang hidup |
| `dead-links.json` | Dibuat otomatis: channel yang mati + alasannya |

## Cara pasang

1. Upload semua file ini ke repo GitHub (struktur folder harus sama, termasuk `.github/workflows/`).
2. **Settings → Pages**: Branch `main`, folder `/ (root)`, lalu Save.
3. **Settings → Actions → General → Workflow permissions**: pilih *Read and write permissions*, lalu Save.
4. Buka tab **Actions**, pilih *Update daftar channel*, lalu klik **Run workflow** supaya `channels.json` langsung dibuat.
5. Buka `https://<username>.github.io/<nama-repo>/`.

Sebelum `channels.json` ada, player otomatis memakai playlist iptv-org langsung.

## Arti status channel di `channels.json`

- `https`: stream pakai HTTPS (wajib di GitHub Pages)
- `cors`: server stream mengizinkan diputar dari situs lain
- `playable`: `https` + `cors` + tidak butuh header khusus. Hanya channel ini yang tampil kalau "Hanya yang bisa diputar" dicentang.

## Pengaturan (opsional)

Isi di bagian `env:` pada langkah "Ambil playlist" di file workflow:

- `PLAYLIST_URL`: playlist lain, misalnya `https://iptv-org.github.io/iptv/categories/news.m3u`
- `TIMEOUT_MS`: batas waktu tes per channel (default 10000)
- `CONCURRENCY`: jumlah tes bersamaan (default 20)

## Jalankan di komputer sendiri

```bash
node scripts/update-channels.mjs   # butuh Node 18+
npx serve .                         # lalu buka http://localhost:3000
```

## Channel internasional

Edit `international.json` untuk menambah atau menghapus channel. Tiap baris berisi:

- `name`: nama yang tampil di player
- `match`: pola nama di playlist iptv-org (regex, tidak peka huruf besar/kecil), misalnya `^DW English`
- `group`: sub-kategori (Berita Dunia, Asia, dan seterusnya)

Setiap hari script mencari maksimal 5 stream yang cocok per channel, mengetes semuanya, lalu memakai yang terbaik. Channel yang tidak ditemukan atau mati semua tercatat di log Actions dan di bagian `international` pada `channels.json`.

### Target dan isi otomatis

- `target`: jumlah channel internasional yang diinginkan (default 100)
- `autoFill`: kalau channel pilihan yang hidup kurang dari target, sisanya diisi dari kategori iptv-org (`documentary`, `sports`, `music`, `kids`, dan lain-lain). `max` adalah jumlah maksimal per kategori. Hanya channel HTTPS yang bisa diputar di browser dan bukan geo-blocked yang diambil, channel Indonesia dilewati, dan nama yang sudah ada tidak diduplikasi.
