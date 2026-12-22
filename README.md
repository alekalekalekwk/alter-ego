# Duo Studio

App Mac buat bikin game Roblox bareng beberapa AI. Lu ngobrol sama ChatGPT, dia yang nyusun rencana dan ngebagi kerjaan ke peran lain, dan app yang ngejalanin antrean, konteks, dan izinnya.

## Jalanin

Pasang atau perbarui app Mac-nya ke `/Applications` (tutup dulu app-nya kalau lagi kebuka):

```bash
pnpm app
```

Habis itu buka **Duo Studio** dari Launchpad atau Spotlight. Nutup jendela nggak matiin app, jadi task tetap jalan. Keluar pakai Cmd+Q.

Buat ngembangin app-nya, `pnpm dev` jalan di http://localhost:4317. App dan `pnpm dev` pakai data yang sama, jadi nggak bisa jalan barengan.

Codex dan Claude Code harus udah login di Mac ini. Kalau mau pakai Studio, buka dulu place-nya.

## Tim dan chat peran

Tiap peran punya chat permanen di sidebar, di bagian **Tim produksi**. ChatGPT tetap chat utama: isinya obrolan, brief, kartu aktivitas, dan laporan akhir. Langkah teknis, tes, izin, dan brief perbaikan ada di chat peran yang ngerjain.

- **Status** (Available, Thinking, Working, Reviewing, Waiting for permission, Paused, Blocked, Offline) dihitung dari proses yang beneran hidup. Brief dan hasil yang nunggu lu nggak ngubah status AI, adanya di **Butuh keputusan**.
- **Nanya progres** di chat peran dijawab app dari catatannya, tanpa manggil model dan tanpa ganggu worker.
- **Ngasih arahan** waktu worker sibuk munculin pilihan: catatan, ubah scope, task baru, atau cuma ngobrol. Produksi tetap satu tahap di satu waktu.
- **Riwayat koordinasi** nampilin pesan antarperan beserta status sampainya.

## Obrolan

Cerita aja maunya apa. Default-nya **Auto**: ChatGPT yang mutusin dijawab langsung, nanya peran lain dulu, atau dijadiin task. Kalau mau ngomong langsung ke peran lain, pakai `@claude` atau dropdown di kotak pesan. Obrolan antarperan dilipat, dan bisa dibuka.

Obrolan cuma bisa baca, dan isinya nggak pernah dianggap izin.

- **Topik:** keputusan yang dikunci dibagi ke obrolan di topik yang sama, dan nggak bocor ke topik lain.
- **Pesan** bisa disalin, dibalas, dijadiin task, dikunci jadi keputusan, atau dicabangin. Ngubah pesan sendiri selalu bikin cabang baru, dan "Jawab ulang" nggak pernah bikin task dua kali.
- **Kelola obrolan** lewat tombol titik tiga atau klik kanan di sidebar. Yang dihapus pindah ke Sampah dan bisa dipulihin lewat Cari. Task, aset, dan keputusan nggak ikut kehapus.
- **Lanjutkan chat lama** nyalin chat Codex atau Claude Code yang tersimpan di Mac ini, lengkap dengan ingatannya. Yang asli nggak berubah.
- **Pintasan:** `⌘N` obrolan baru, `⌘K` cari, `⇧⌘S` sidebar, `⌘V` tempel gambar, `Enter` kirim, `Shift+Enter` baris baru, `Esc` tutup.

## Lampiran gambar

Seret gambar dari Finder, browser, atau app lain ke obrolan, chat peran, atau kotak revisi. `⌘V` dan tombol lampiran juga bisa. Jenisnya PNG, JPG, WebP, dan HEIC, maksimal 10 sekali kirim.

- Gambarnya masuk draf dulu, nggak langsung kekirim. Isinya dicek di Mac ini, HEIC diubah pakai `sips`, dan metadata foto dibuang.
- Salinannya disimpan di `data/images`, jadi tetap ada walau file aslinya pindah.
- Waktu ChatGPT nanya peran lain atau bikin task, gambarnya ikut dikirim sebagai gambar, sekali buat tiap sesi.
- Gambar dari web yang cuma ngasih alamat baru diambil setelah lu klik **Ambil**.

## Gambar di pesan

AI dan owner bisa nulis `![keterangan](alamat)` dengan path Mac, path relatif dari `workspace/`, `file://`, atau `https://`. Jenisnya PNG, JPG, WebP, dan GIF.

- Halaman app nggak bisa minta file sembarangan. Alamatnya harus ada di pesan, folder aslinya harus udah diizinin owner, dan isi file-nya harus gambar.
- Izin folder diminta di tempat gambarnya, dan bisa dicabut di panel Konteks. Folder tersembunyi, `Library`, dan folder sistem nggak pernah ditawarin. Jalan pintas ke luar folder ditolak.
- Gambar dari web baru dimuat setelah situsnya diizinin.
- Yang udah tampil disalin ke `data/media`, jadi tetap ada walau file aslinya pindah.

## Project Memory

Tiap pesan, brief, serah terima, dan review otomatis dibekali potongan catatan yang cocok, lengkap dengan sumber dan tanggalnya. Panel **Konteks** nunjukin persis apa yang dikirim ke tiap peran.

- **Sumber** diatur di `data/memory.json`: Vault Obsidian, folder produksi, kategori, topik, dan alias. Vault cuma dibaca. Di kode nggak ada jalur buat nulis ke sana.
- **Index** ada di `data/memory.db` (SQLite FTS5) dan jalan lokal. Cuma file yang berubah yang dibaca ulang. Cadangan (`.bak`, `backup`) dan symlink dilewat, kunci dan password disensor. File ini boleh dihapus: catatan diindeks ulang, tapi hasil impor harus diulang.
- **File iCloud** yang belum keunduh dicatat namanya dulu. Isinya baru dibuka kalau cocok sama pertanyaan, maksimal delapan file sekali jalan.
- **"Vault connected"** cuma muncul kalau isi catatan terbaru berhasil dibaca dan ketemu lagi lewat pencarian.
- **Keputusan** cuma yang dikunci owner. Yang kecatat di Vault ditampilin sebagai calon. Keputusan lama lepas waktu penggantinya dikunci.
- **Impor riwayat** selalu lewat pilihan dan pratinjau. Potongan yang nggak nyebut topik proyek dilewat, dan chat aslinya cuma dibaca.
- **Usulan catatan** muncul setelah hasil task diterima. Bentuknya pratinjau yang bisa disalin.

Contoh `data/memory.json`:

```json
{
  "sources": [{ "id": "vault", "kind": "vault", "label": "Vault", "path": "/path/ke/vault" }],
  "folders": { "Monster": "monsters", "Map": "map" },
  "topics": [{ "name": "Nama Monster", "category": "monsters", "aliases": ["NM01"] }],
  "logs": ["Log", "Todo.md"],
  "places": ["Nama Place"]
}
```

## Alur task

1. ChatGPT nulis brief: tahap, peran, alat, batasan, dan kriteria beserta bukti yang dibutuhin. App nolak rencana yang nggak bisa dijalanin.
2. **Lu setujui atau minta revisi.** Ini belum ngizinin aksi apa pun.
3. App ngejalanin tahapnya satu-satu dan ngirim paket serah terima ke tiap peran.
4. Tiap hasil balik ke ChatGPT buat direview. Kalau kurang, dia nulis brief perbaikan. Maksimal dua putaran otomatis per versi brief.
5. **Lu terima, minta revisi, atau terima desainnya aja** sambil nahan pemasangan.

Sebelum tahap mulai, app nyoba dulu kemampuan yang dibutuhin. Kalau alatnya kurang, task ditahan dengan alasannya, dan jatah revisi nggak kepotong: revisi kreatif, kendala teknis, dan permintaan bukti dihitung terpisah. Task bisa dijeda, dilanjutin dari checkpoint, atau dipindahin ke peran lain. **Task yang dibatalkan atau selesai** bisa dilanjutin sebagai task baru yang bawa brief, file, review, kendala, dan kriteria yang udah lulus. Checksum-nya dicocokin lagi, dan yang berubah harus diuji ulang. Task lamanya nggak berubah, dan izin serta persetujuannya nggak ikut. Bilang "gas lanjut" di obrolan juga bisa: app yang nentuin dilanjutin, dicek kendalanya, atau ditawarin task baru.

**Butuh keputusan** cuma nampilin yang masih berlaku, dikelompokin per jenis. Task bisa diarsipin tanpa dianggap setuju atau batal. **Usulan pemulihan** nunjukin jatah mana yang habis gara-gara alat, dan baru berlaku setelah disetujui.

Kriteria cuma bisa lulus kalau app megang bukti yang cocok. Gerak butuh video, perilaku Play butuh aksi Play yang tercatat, bunyi dan rasa main dinilai lu. Selain itu statusnya "belum diuji".

## Izin

Satu izin cuma buat satu aksi: ngubah Studio, script Blender, generate audio, upload, Play, atau Save. App baca sendiri targetnya, lalu ngecek ulang target, isi script, dan biaya tepat sebelum jalan. Kalau ada yang berubah, izinnya hangus. Publish nggak ada di app.

**Folder terpercaya** diatur sekali di **Izin dan akses**: tingkat izin, lama berlaku, dan peran mana yang boleh. Banyak file di satu folder cukup satu permintaan. Tiap baca dan tulis dicek ulang lokasinya, jadi symlink ke luar, file kunci, dan folder sistem tetap ditolak. Vault selalu cuma dibaca. Peran Codex dikurung lewat profil sandbox Codex dengan daftar folder yang sama.

**Eksekusi lokal** ngejalanin tes Python, Luau, dan Node lewat `sandbox-exec`: tanpa shell, tanpa jaringan, cuma baca folder yang dibuka, dan cuma nulis ke folder hasilnya. Izinnya nempel ke isi script, jadi script yang berubah minta izin lagi. Backup, checksum, cek CSV/JSON/ZIP, grafik, dan laporan dikerjain kode app sendiri. Luau butuh program `luau` atau `lune` yang dipasang sendiri.

Setiap aksi dicatat ke disk. Kalau app mati di tengah aksi, task-nya ditahan sampai lu ngecek hasilnya, dan aksinya nggak diulang sendiri. Upload dan generate yang persis sama ditolak.

## Peran

| Peran | Lewat | Alat |
|---|---|---|
| ChatGPT, Art Director | Codex | Baca aja, termasuk Studio |
| Claude, Lead Programmer | Claude | File, tes lokal, Studio |
| Astra, 3D Artist | Codex | Blender |
| Lead Horror Designer | Codex | Baca aja, termasuk Studio |
| GPT Audio | Codex | ElevenLabs |

Peran bisa diubah atau ditambah lewat `data/roles.json`, tanpa restart:

```json
[{ "id": "ui", "name": "UI Designer", "title": "HUD dan menu", "via": "codex", "can": ["studio_read"], "instructions": "Kamu UI designer game ini." }]
```

`via` isinya `codex`, `claude`, atau `null` kalau belum punya konektor. Peran yang nggak nyambung ditahan, dan app nyiapin paket serah terimanya. `"off": true` ngilangin peran bawaan.

## Blender dan ElevenLabs

- **Blender** jalan di proses latar pakai server MCP dari ekstensi Blender di Claude Desktop. Scene yang lagi kebuka di layar nggak kesentuh. Tapi script Blender itu Python biasa yang bisa ngakses file lain di Mac, jadi baca dulu sebelum ngizinin.
- **ElevenLabs** pakai login yang disimpan Codex. Kalau putus, login ulang:

```bash
codex mcp login elevencreative
```

- **Masukin aset ke Roblox** butuh folder `workspace/assets` diizinin buat upload di Roblox Studio.

## Isi folder

- `workspace/ART_DIRECTION.md`: arah visual proyek. Perubahannya lewat usulan di panel Konteks, dan versi lamanya disimpan.
- `workspace/tasks/<id>/`: catatan task dan paket serah terima.
- `workspace/assets/<id>/`: model, video, dan audio tiap task.
- `data/`: riwayat, izin, gambar, dan salinan tiap versi bukti.
- `server/flow.ts` ngejalanin rencana, `ledger.ts` izin, `evidence.ts` aturan bukti, `memory.ts` serah terima, `library.ts` index catatan, `recall.ts` pemilihan konteks, `chat.ts` obrolan, `pictures.ts` gambar di pesan, `team.ts` status dan chat peran, `access.ts` izin folder, `runner.ts` dan `sandbox.ts` eksekusi lokal, `backup.ts`, `verify.ts` cek bukti, `preflight.ts` cek kemampuan, `recovery.ts` usulan pemulihan, `heritage.ts` warisan task lanjutan, `director.ts` dan `claude.ts` sambungan ke AI.
- `fixtures/`: AI palsu buat simulasi dan tes.
- `desktop/`: jendela app Mac dan skrip buat ngerakitnya.

`workspace/` dan `data/` nggak masuk Git.

## Pengaturan

Lewat environment variable: `DUO_WORKSPACE` (folder project game), `DUO_DATA`, `PORT`, `CODEX_MODEL`, `CLAUDE_MODEL`, `BLENDER_PATH`, `BLENDER_MCP`.

## Cek

```bash
pnpm check
pnpm test
pnpm cek-koneksi
pnpm simulasi
```

`cek-koneksi` ngecek sambungan ke Studio, Blender, dan ElevenLabs. Dia nggak manggil model dan nggak makan kredit.

`simulasi` jalan di http://localhost:4318 dengan AI palsu dan folder sementara. Nggak ada AI, Studio, Blender, atau kredit yang kepakai.
