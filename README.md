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

## Obrolan

Cerita aja maunya apa. Default-nya **Auto**: ChatGPT yang mutusin dijawab langsung, nanya peran lain dulu, atau dijadiin task. Kalau mau ngomong langsung ke peran lain, pakai `@claude` atau dropdown di kotak pesan. Obrolan antarperan dilipat, dan bisa dibuka.

Obrolan cuma bisa baca, dan isinya nggak pernah dianggap izin.

- **Topik:** keputusan yang dikunci dibagi ke obrolan di topik yang sama, dan nggak bocor ke topik lain.
- **Pesan** bisa disalin, dibalas, dijadiin task, dikunci jadi keputusan, atau dicabangin. Ngubah pesan sendiri selalu bikin cabang baru, dan "Jawab ulang" nggak pernah bikin task dua kali.
- **Kelola obrolan** lewat tombol titik tiga atau klik kanan di sidebar. Yang dihapus pindah ke Sampah dan bisa dipulihin lewat Cari. Task, aset, dan keputusan nggak ikut kehapus.
- **Lanjutkan chat lama** nyalin chat Codex atau Claude Code yang tersimpan di Mac ini, lengkap dengan ingatannya. Yang asli nggak berubah.
- **Pintasan:** `⌘N` obrolan baru, `⌘K` cari, `⇧⌘S` sidebar, `⌘V` tempel gambar, `Enter` kirim, `Shift+Enter` baris baru, `Esc` tutup.

## Gambar di pesan

AI dan owner bisa nulis `![keterangan](alamat)` dengan path Mac, path relatif dari `workspace/`, `file://`, atau `https://`. Jenisnya PNG, JPG, WebP, dan GIF.

- Halaman app nggak bisa minta file sembarangan. Alamatnya harus ada di pesan, folder aslinya harus udah diizinin owner, dan isi file-nya harus gambar.
- Izin folder diminta di tempat gambarnya, dan bisa dicabut di panel Konteks. Folder tersembunyi, `Library`, dan folder sistem nggak pernah ditawarin. Jalan pintas ke luar folder ditolak.
- Gambar dari web baru dimuat setelah situsnya diizinin.
- Yang udah tampil disalin ke `data/media`, jadi tetap ada walau file aslinya pindah.

## Alur task

1. ChatGPT nulis brief: tahap, peran, alat, batasan, dan kriteria beserta bukti yang dibutuhin. App nolak rencana yang nggak bisa dijalanin.
2. **Lu setujui atau minta revisi.** Ini belum ngizinin aksi apa pun.
3. App ngejalanin tahapnya satu-satu dan ngirim paket serah terima ke tiap peran.
4. Tiap hasil balik ke ChatGPT buat direview. Kalau kurang, dia nulis brief perbaikan. Maksimal dua putaran otomatis per versi brief.
5. **Lu terima, minta revisi, atau terima desainnya aja** sambil nahan pemasangan.

Kriteria cuma bisa lulus kalau app megang bukti yang cocok. Gerak butuh video, perilaku Play butuh aksi Play yang tercatat, bunyi dan rasa main dinilai lu. Selain itu statusnya "belum diuji".

## Izin

Satu izin cuma buat satu aksi: ngubah Studio, script Blender, generate audio, upload, Play, atau Save. App baca sendiri targetnya, lalu ngecek ulang target, isi script, dan biaya tepat sebelum jalan. Kalau ada yang berubah, izinnya hangus. Publish nggak ada di app.

Setiap aksi dicatat ke disk. Kalau app mati di tengah aksi, task-nya ditahan sampai lu ngecek hasilnya, dan aksinya nggak diulang sendiri. Upload dan generate yang persis sama ditolak.

## Peran

| Peran | Lewat | Alat |
|---|---|---|
| ChatGPT, Art Director | Codex | Baca aja, termasuk Studio |
| Claude, Lead Programmer | Claude | File di `workspace/`, Studio |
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
- `server/flow.ts` ngejalanin rencana, `ledger.ts` izin, `evidence.ts` aturan bukti, `memory.ts` konteks, `chat.ts` obrolan, `pictures.ts` gambar di pesan, `director.ts` dan `claude.ts` sambungan ke AI.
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
