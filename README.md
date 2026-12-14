# Ngobrol 💬 — Chat Pribadi PWA

Aplikasi chat pribadi antar pengguna (1-on-1) yang bisa **di-install di HP sebagai PWA**.

**Fitur:**
- ✅ Login + akun pertama otomatis jadi **admin** (admin bisa tambah user, reset sandi, hapus user)
- ✅ Chat **private 1-on-1** antar user
- ✅ Kirim **teks, gambar, video, dan emoji** (ada emoji picker; di HP bisa pakai keyboard emoji bawaan)
- ✅ **Edit profil**: avatar, nama tampilan, bio, ganti password
- ✅ Notifikasi unread (badge + judul tab), tanda sudah dibaca per percakapan
- ✅ **PWA**: installable di Android/iOS, bisa dibuka offline (halaman)
- ✅ Deploy lewat **dashboard Cloudflare Pages (Direct Upload)** — tanpa Git, tanpa bikin Worker terpisah
- ✅ Database **Turso** — cukup isi 2 environment variables

---

## Isi folder ini

| File | Fungsi |
| --- | --- |
| `index.html` | Seluruh tampilan aplikasi (SPA, CSS & JS inline) |
| `_worker.js` | API backend (auth, chat, upload, admin). Nama `_worker.js` adalah **fitur resmi Cloudflare Pages** ("Advanced Mode") — bukan Worker terpisah. Wajib bernama persis begitu. |
| `sw.js` | Service worker (PWA, cache halaman) |
| `manifest.json` | Manifest PWA (nama, ikon, warna) |
| `icons/` | Ikon aplikasi |

---

## Langkah deploy (±10 menit)

### 1. Siapkan database Turso

1. Buat akun di [app.turso.tech](https://app.turso.tech) (gratis).
2. Buat database baru, mis. `ngobrol`, lokasi Singapore (sgp) biar dekat + cepat.
3. Ambil **Database URL** (bentuknya `libsql://ngobrol-<org>.turso.io`).
4. Buat **token**: pakai Turso CLI `turso db tokens create ngobrol`, atau di dashboard Turso bagian token/database → "Create token". ⚠️ Token hanya ditampilkan sekali — simpan.

> Tidak perlu buat tabel manual — tabel dibuat **otomatis** saat aplikasi pertama kali diakses.

### 2. Deploy ke Cloudflare Pages

1. Zip isi folder ini terlebih dahulu kalau belum: file `index.html`, `_worker.js`, `sw.js`, `manifest.json`, `icons/` harus di **root** zip (yang disediakan `ngobrol.zip` sudah benar).
2. Buka [dash.cloudflare.com](https://dash.cloudflare.com) → **Workers & Pages** → **Create** → pilih tab **Pages** → **Upload assets** (Direct Upload).
3. Kasih nama project, mis. `ngobrol` → **Deploy site** → drag & drop folder/zip → Deploy.
4. Setelah jadi, situs live di `https://ngobrol.pages.dev` (atau nama project kamu).

### 3. Isi environment variables

1. Di project Pages → **Settings** → **Environment variables** → **Production** (disarankan juga isi Preview):
   - `TURSO_DATABASE_URL` → `libsql://ngobrol-xxx.turso.io`
   - `TURSO_AUTH_TOKEN` → token dari langkah 1 (type: **Secret**)
2. **Penting:** environment variables baru aktif setelah **deployment baru**. Buka tab **Deployments** → **Create deployment** (upload ulang zip-nya) atau **Retry deployment**.

### 4. Mulai pakai

1. Buka URL Pages → muncul halaman **Buat Akun Admin** (hanya muncul saat database masih kosong).
2. Buat akun admin → login.
3. Klik avatar kamu (kiri atas) → **Kelola Pengguna** → **+ Tambah Pengguna** (isi nama, username, password) → bagikan kredensial ke user tersebut.
4. Di HP: buka situsnya di Chrome/Safari → menu → **Instal aplikasi / Add to Home Screen** → jadi aplikasi sendiri.

### Update aplikasi nanti

Upload ulang zip terbaru via **Deployments → Create deployment**. Environment variables & domain tidak berubah. Kalau kamu mengubah file frontend, naikkan versi cache di `sw.js` (ubah `ngobrol-v1` → `ngobrol-v2`) supaya pengguna dapat versi baru.

---

## Batasan & catatan

- **Gambar** maks 5 MB — otomatis dikompres di HP sebelum dikirim (sisi klien, jadi hemat kuota).
- **Video** maks 12 MB. Bisa diubah di `_worker.js` (konstanta `MAX_VIDEO`) dan `index.html` (variabel `S.limits`). Media disimpan sebagai blob di Turso, jadi perhatikan kuota penyimpanan paket Turso kamu.
- Pesan masuk di-poll tiap ±3 detik (bukan WebSocket) — responsif tapi bukan real-time penuh; hemat dan kompatibel dengan Cloudflare Pages.
- Menghapus user (admin) tidak menghapus riwayat pesannya — pesan lama tetap terlihat untuk lawan chat dengan nama "Akun dihapus".
- **Lupa password admin?** Hapus akunnya lewat Turso shell (`turso db shell ngobrol` → `DELETE FROM users WHERE username='admin';`) → halaman setup admin muncul lagi. Atau admin lain bisa reset sandi dari menu Kelola Pengguna.
- **Ganti nama aplikasi**: ubah `<title>` & nama di `index.html`, `manifest.json` (name/short_name), dan `sw.js` (opsional).
- Keamanan: password di-hash PBKDF2-SHA256 (100k iterasi), sesi via cookie HttpOnly 30 hari, semua endpoint cek sesi & kepesertaan percakapan.

## Struktur database (dibuat otomatis)

`users` (akun & profil) · `sessions` (login) · `conversations` (pasangan chat, unik per pasangan) · `messages` (pesan + media) · `media` (blob gambar/video/avatar) · `read_state` (posisi baca per user per percakapan)
