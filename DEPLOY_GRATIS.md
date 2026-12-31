# Panduan Deploy Gratis Rp 0 (Web, Windows, Android, iOS)

Seluruh komponen inti **Anki Shinkansen v2.0** dirancang berjalan **Rp 0 tanpa kartu kredit**:
- **AI (Doc2Anki & Perbaiki Leech)**: Gemini API Free Tier (`gemini-3.5-flash-lite` / `gemini-3.1-flash-lite`)
- **Akun & Sync**: Firebase Spark Plan (IndexedDB lokal + Delta Sync hemat kuota)
- **Install Multi-Platform**: PWA (*Install App* / *Add to Home Screen*) — tanpa biaya Play Store / App Store

---

## Opsi 1 (Rekomendasi): Vercel Hobby Free — Tidak Pernah Sleep

1. **Upload folder proyek ke GitHub** (pastikan file `.env` **TIDAK** ikut ter-upload).
2. Buka [vercel.com](https://vercel.com), login dengan GitHub → **Add New → Project** → pilih repo `ANKI-SHINKANSEN`.
   - File `vercel.json` dan folder `api/` sudah otomatis terdeteksi.
3. Di bagian **Environment Variables**, tambahkan:
   - Name: `GEMINI_API_KEY`
   - Value: *(salin dari file `.env` lokal Anda)*
4. Klik **Deploy**. Setelah selesai, Anda akan mendapat URL HTTPS permanen seperti `https://anki-shinkansen-xxx.vercel.app`.

### Wajib Agar Login Google Berfungsi di Domain Online
1. Buka **Firebase Console** → proyek `trans-helper-ldzmz`.
2. Masuk ke **Authentication → Settings → Authorized domains**.
3. Klik **Add domain** → masukkan domain Vercel Anda (mis. `anki-shinkansen-xxx.vercel.app`).

---

## Cara Install di 4 Platform (Rp 0)

| Platform | Langkah Install |
| :--- | :--- |
| **Web** | Buka URL `https://...vercel.app` di browser mana saja. |
| **Windows** | Buka di **Chrome / Edge** → klik ikon **Install App** di pojok kanan bilah alamat → otomatis muncul di Desktop & Start Menu. |
| **Android** | Buka di **Chrome** → menu `⋮` → **Install app / Add to Home screen** → ikon mandiri + akses kamera untuk Doc2Anki. |
| **iOS (iPhone/iPad)** | Buka di **Safari** → tombol **Share** → **Add to Home Screen**. |

> **Catatan:** Fitur **AnkiConnect Desktop Push** hanya berjalan ketika aplikasi dibuka secara lokal di laptop yang menjalankan Anki Desktop (`127.0.0.1:8765`). Untuk versi online/HP, gunakan **Download `.apkg`**.

---

## Opsi 2 (Cadangan Gratis): Render.com Free

File `render.yaml` sudah disiapkan jika Anda ingin menjalankan backend `dist/server.cjs` langsung tanpa serverless:
1. Buka [render.com](https://render.com) → **New → Blueprint** → hubungkan repo GitHub.
2. Masukkan `GEMINI_API_KEY` di environment variable → **Deploy**.
*(Catatan: Render Free tidur setelah 15 menit idle dan butuh ~30–40 detik saat dipanggil pertama kali; belajar kartu & statistik tetap instan offline via IndexedDB.)*

---

## Opsi 3: Pemakaian Lokal di Laptop Windows (1-Klik)

Klik dua kali file **`Start-Anki-Shinkansen.bat`** di folder proyek ini. Server lokal akan otomatis menyala dan membuka `http://localhost:3000` di browser Anda (semua fitur lokal + AnkiConnect Desktop langsung aktif).
