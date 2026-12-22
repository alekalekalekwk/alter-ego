# Duo Studio

App lokal buat bikin game Roblox bareng dua AI. ChatGPT jadi art director, Claude jadi programmer, dan lu yang mutusin.

## Jalanin

```bash
pnpm dev
```

Buka http://localhost:4317. Codex dan Claude Code harus udah login di Mac ini. Kalau mau pakai Studio, buka dulu place-nya.

## Obrolan

Ngobrol sama ChatGPT atau Claude di satu tempat. AI yang satu otomatis dikasih isi obrolan lu dengan yang lain, jadi nggak perlu copy paste. Lu juga bisa nempel gambar.

Obrolan cuma bisa baca, jadi tetap bisa dipakai waktu ada task yang jalan. ChatGPT bisa ngusulin task atau arah visual baru, dan lu yang mutusin dipakai atau nggak.

## Alur task

1. Lu nulis permintaan.
2. ChatGPT nulis brief. **Lu setujui atau minta ubah.**
3. ChatGPT bikin model 3D dan audio, kalau brief-nya butuh.
4. Claude ngerjain kode dan Studio. Dilewatin kalau task-nya cuma aset.
5. ChatGPT nge-review hasil aslinya. Kalau kurang, balik ke yang ngerjain, maksimal 2 kali otomatis.
6. **Lu terima atau minta ubah.**

## Siapa boleh apa

| | ChatGPT | Claude |
|---|---|---|
| File di `workspace/` | Baca | Baca dan tulis, tanpa izin per file |
| File di luar `workspace/` | Bisa baca | Minta izin |
| Roblox Studio, baca | Bisa | Bisa |
| Roblox Studio, ngubah atau playtest | Nggak bisa | Minta izin setiap kali |
| Terminal | Cuma baca | Nggak ada |
| Blender | Minta izin tiap script, cuma di file dalam `workspace/` | Nggak bisa |
| ElevenLabs | Minta izin tiap generate, dengan perkiraan biaya | Nggak bisa |
| Upload ke Roblox | Nggak bisa | Minta izin satu-satu, karena permanen |

Cuma satu tahap task yang jalan di satu waktu, jadi dua AI nggak pernah ngubah game barengan.

Waktu nolak permintaan Claude, lu bisa nulis arahan. Claude langsung nyesuaiin, dan ChatGPT ikut tahu waktu review.

"Izinin selama task ini" berlaku buat semua pemakaian tool itu sampai task selesai. Buat `execute_luau`, itu artinya kode apa pun, jadi pakai seperlunya.

## Blender dan ElevenLabs

- **Blender** jalan di proses latar pakai server MCP dari ekstensi Blender di Claude Desktop. Scene yang lagi kebuka di layar nggak kesentuh. Tapi script Blender itu Python biasa yang bisa ngakses file lain di Mac, jadi baca dulu sebelum ngizinin.
- **ElevenLabs** pakai login yang disimpan Codex. Kalau putus, login ulang:

```bash
codex mcp login elevencreative
```

- **Masukin aset ke Roblox** butuh folder `workspace/assets` diizinin buat upload di Roblox Studio.

## Isi folder

- `workspace/ART_DIRECTION.md`: gaya game lu. ChatGPT baca ini setiap bikin brief baru. Versi lamanya disimpan di `data/art-direction/`.
- `workspace/tasks/<id>/`: brief dan review tiap task.
- `workspace/assets/<id>/`: model, preview, dan audio tiap task.
- `data/`: riwayat, obrolan, dan gambar.
- `server/flow.ts`: alur kerja. `server/director.ts` dan `server/claude.ts`: kerjaan tiap AI. `server/policy.ts`: aturan izin ChatGPT. `server/chat.ts`: obrolan.

`workspace/` dan `data/` nggak masuk Git.

## Pengaturan

Lewat environment variable: `DUO_WORKSPACE` (folder project game), `DUO_DATA`, `PORT`, `CODEX_MODEL`, `CLAUDE_MODEL`, `BLENDER_PATH`, `BLENDER_MCP`.

## Cek

```bash
pnpm check
pnpm test
pnpm cek-koneksi
```

`cek-koneksi` ngecek sambungan ke Studio, Blender, dan ElevenLabs. Dia nggak manggil model dan nggak makan kredit.
