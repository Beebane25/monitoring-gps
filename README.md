# TrackDrive GPS v2.0

Sistem monitoring GPS realtime untuk perusahaan rental kendaraan.
Mendukung perangkat **Teltonika FMB130** dan seri FMB lainnya.

## Ringkasan

TrackDrive GPS v2.0 adalah solusi lengkap untuk memantau armada kendaraan rental secara realtime.
Sistem ini terdiri dari TCP server yang menerima data langsung dari perangkat GPS, REST API untuk
akses data, panel admin multi-user, dan dashboard web interaktif dengan peta realtime.

---

## Fitur

### 🔐 Keamanan (v2.0)
- **Autentikasi Multi-User** — Login/logout dengan password ter-hash (bcryptjs)
- **Session Management** — Token session berbasis cookie HttpOnly (24 jam)
- **API Key** — Semua endpoint API dilindungi API key (opsional)
- **Whitelist IMEI** — Hanya perangkat GPS terdaftar yang boleh terhubung
- **Rate Limiting** — Proteksi brute-force (100 req/menit untuk API, 10 req/menit untuk auth)
- **CORS Protection** — Kontrol akses cross-origin

### 🗺️ Geofencing
- **Zona Lingkaran** — Geofence berbasis pusat + radius
- **Zona Polygon** — Geofence berbasis titik-titik koordinat
- **Alert Masuk/Keluar** — Notifikasi saat kendaraan memasuki atau meninggalkan zona
- **Per-Device** — Geofence bisa diikat ke device tertentu atau berlaku global

### 🚨 Sistem Alert
- **Speed Alert** — Notifikasi saat kecepatan melebihi threshold (default: 120 km/h)
- **Geofence Alert** — Notifikasi masuk/keluar zona
- **Device Offline** — Notifikasi otomatis jika device tidak mengirim data > 30 menit
- **Acknowledgement** — Alert bisa ditandai sudah dibaca (acknowledged)

### 🚗 Tracking Kendaraan
- **Auto-Track** — Otomatis membuat dan menutup track per perjalanan
- **Idle Detection** — Track otomatis ditutup setelah 5 menit idle
- **Multi-Device** — Mendukung banyak perangkat sekaligus
- **Server-Side Track** — Track disimpan di server, tidak hilang jika browser ditutup

### 👥 Multi-User & Admin
- **Role-Based Access** — Admin (full akses) dan Viewer (baca saja)
- **Admin Panel** — Panel admin lengkap untuk mengelola user
- **User Management** — Create/delete user via API atau panel admin
- **Login History** — Timestamp login terakhir per user

### 📊 Laporan & Export
- **Laporan Harian** — Ringkasan perjalanan per hari
- **Laporan Rentang** — Ringkasan perjalanan dalam rentang tanggal
- **Export CSV** — Ekspor posisi ke file CSV
- **Export JSON** — Ekspor semua data device ke JSON
- **Statistik** — Jarak tempuh, kecepatan avg/max, durasi perjalanan

### 🌐 Frontend Web
- **Peta Realtime** — Posisi kendaraan diupdate langsung di peta (Leaflet)
- **Multi-Vehicle Dashboard** — Monitor banyak kendaraan sekaligus
- **Record Track** — Rekam manual titik-titik perjalanan
- **Replay Track** — Putar ulang perjalanan dengan kontrol timeline
- **Breadcrumb Markers** — Titik-titik sepanjang rute dengan warna kecepatan
- **Panel Admin** — Manajemen user dan sistem

### ⚙️ Server
- **TCP Server** — Menerima data dari FMB130 via protokol Teltonika Codec 8
- **REST API** — Endpoint lengkap untuk akses data dari frontend/aplikasi lain
- **Database SQLite** — Penyimpanan data GPS yang efisien dan portable (better-sqlite3)
- **Auto Cleanup** — Data posisi otomatis dibersihkan setelah 90 hari
- **Offline Detection** — Pengecekan device offline setiap 15 menit
- **Graceful Shutdown** — Server ditutup dengan bersih saat menerima signal stop
- **CRC32 Validation** — Validasi checksum pada paket Teltonika

---

## Instalasi

### 1. Instal Node.js

Download dari https://nodejs.org (versi 18+ direkomendasikan).

```bash
# Cek versi
node --version
npm --version
```

### 2. Install Dependencies

```bash
cd "project monitoring gps"
npm install
```

Pastikan dependencies berikut terinstall:
- `better-sqlite3` — Driver SQLite yang cepat
- `bcryptjs` — Hashing password untuk autentikasi user
- `cookie-parser` — Parsing cookie untuk session management

Jika ada dependency yang missing, install manual:
```bash
npm install better-sqlite3 bcryptjs cookie-parser
```

### 3. Konfigurasi Environment

```bash
# Copy file contoh
cp .env.example .env

# Edit .env sesuai kebutuhan
```

### 4. Buat User Admin

Server tidak memiliki user admin default. Anda harus membuat user admin
setelah server pertama kali dijalankan (lihat bagian "Buat User Admin Pertama").

### 5. Jalankan Server

```bash
npm start
```

Atau:
```bash
node server.js
```

Server akan berjalan di:
- **Frontend Dashboard:** http://localhost:3000
- **Admin Panel:** http://localhost:3000/admin
- **TCP Server (FMB130):** port 5027

### 6. Testing dengan Simulator

Di terminal baru:
```bash
npm test
```

Atau:
```bash
node test-simulator.js
```

---

## Buat User Admin Pertama

Server tidak menyediakan user admin default. Anda harus membuatnya
setelah server berjalan pertama kali.

### Cara 1: Via API langsung

```bash
# Pastikan server sudah berjalan
# Jika API_KEY sudah diset, tambahkan header X-API-Key

curl -X POST http://localhost:3000/api/admin/user \
  -H "Content-Type: application/json" \
  -H "X-API-Key: API_KEY_ANDA" \
  -d '{"username":"admin","password":"password_kuat_anda","role":"admin"}'
```

### Cara 2: Via script Node.js

```bash
node -e "
const GPSDatabase = require('./database');
const bcrypt = require('bcryptjs');
const db = new GPSDatabase('./trackdrive.db').open();
const hash = bcrypt.hashSync('password_kuat_anda', 10);
db.registerUser('admin', hash, 'admin');
console.log('Admin user created!');
db.close();
"
```

---

## Konfigurasi (Environment Variables)

Buat file `.env` berdasarkan `.env.example`:

| Variable | Default | Deskripsi |
|----------|---------|-----------|
| `TCP_PORT` | `5027` | Port TCP untuk koneksi FMB130 |
| `TCP_HOST` | `0.0.0.0` | Bind address TCP server |
| `HTTP_PORT` | `3000` | Port HTTP untuk API + frontend |
| `HTTP_HOST` | `0.0.0.0` | Bind address HTTP server |
| `DB_PATH` | `./trackdrive.db` | Path file database SQLite |
| `API_KEY` | _(kosong)_ | API key untuk proteksi endpoint (jika diset, semua `/api/*` butuh header `X-API-Key`) |
| `ALLOWED_IMEIS` | _(kosong)_ | IMEI whitelist, koma-separated (jika diset, hanya device ini yang boleh terhubung via TCP) |
| `CORS_ORIGIN` | _(kosong)_ | Origin yang diizinkan CORS (jika kosong, semua origin diizinkan) |
| `SESSION_SECRET` | `trackdrive-session-secret-change-me` | Secret key untuk generate session token |

### Contoh `.env` lengkap

```env
# TCP server settings
TCP_PORT=5027
TCP_HOST=0.0.0.0

# HTTP server settings
HTTP_PORT=3000
HTTP_HOST=0.0.0.0

# Database
DB_PATH=./trackdrive.db

# API Key (opsional tapi sangat direkomendasikan)
API_KEY=my-super-secret-api-key-ganti-ini

# IMEI Whitelist (opsional, koma-separated)
ALLOWED_IMEIS=860000051432619,860000051432620

# CORS (opsional)
CORS_ORIGIN=http://localhost:3000

# Session Secret (WAJIB diganti untuk produksi)
SESSION_SECRET=ubah-ini-dengan-string-acak-yang-panjang
```

---

## API Endpoints

### Autentikasi

| Method | Endpoint | Deskripsi |
|--------|----------|-----------|
| POST | `/api/auth/login` | Login user (username + password) |
| POST | `/api/auth/logout` | Logout user |
| GET | `/api/auth/me` | Info user yang sedang login |

> **Catatan:** Endpoint auth dilindungi rate limiting (10 req/menit per IP) tapi TIDAK memerlukan API key.

### Device & Status

| Method | Endpoint | Deskripsi |
|--------|----------|-----------|
| GET | `/api/status` | Status server & device terkoneksi |
| GET | `/api/devices` | Daftar semua device |
| GET | `/api/device/:id` | Detail device + statistik |
| PUT | `/api/device/:id` | Update info device (name, plate) |

### Posisi

| Method | Endpoint | Deskripsi |
|--------|----------|-----------|
| GET | `/api/positions/:id` | Posisi device (query: from, to, page, pageSize) |
| GET | `/api/positions/:id/today` | Posisi hari ini |
| GET | `/api/positions/:id/latest` | Posisi terakhir |
| GET | `/api/positions/:id/all` | Semua posisi (max 50.000) |

### Track (Lokal Browser)

| Method | Endpoint | Deskripsi |
|--------|----------|-----------|
| GET | `/api/tracks/:id` | Daftar track device |
| GET | `/api/track/:trackId` | Detail track + posisi |
| DELETE | `/api/track/:trackId` | Hapus track |

### Server-Side Track

| Method | Endpoint | Deskripsi |
|--------|----------|-----------|
| GET | `/api/server-tracks` | Semua server track |
| GET | `/api/server-tracks/:deviceId` | Track untuk device tertentu |
| GET | `/api/server-track/:trackId` | Detail server track |
| POST | `/api/server-track` | Simpan server track baru |
| DELETE | `/api/server-track/:trackId` | Hapus server track |

### Geofencing

| Method | Endpoint | Deskripsi |
|--------|----------|-----------|
| GET | `/api/geofences` | Daftar semua geofence (query: deviceId) |
| POST | `/api/geofence` | Buat geofence baru (circle/polygon) |
| PUT | `/api/geofence/:id` | Update geofence |
| DELETE | `/api/geofence/:id` | Hapus geofence |

### Alert

| Method | Endpoint | Deskripsi |
|--------|----------|-----------|
| GET | `/api/alerts` | Daftar alerts (query: deviceId, unacknowledged, limit) |
| GET | `/api/alerts/count` | Jumlah alert belum di-ack per device |
| PUT | `/api/alert/:id/acknowledge` | Tandai alert sudah dibaca |

### Laporan

| Method | Endpoint | Deskripsi |
|--------|----------|-----------|
| GET | `/api/report/daily` | Laporan harian (query: deviceId, date) |
| GET | `/api/report/range` | Laporan rentang tanggal (query: deviceId, from, to) |

### Export

| Method | Endpoint | Deskripsi |
|--------|----------|-----------|
| GET | `/api/export/:id` | Export semua data device (JSON) |
| GET | `/api/export/csv/:deviceId` | Export posisi ke CSV (query: from, to) |

### Admin (Butuh Role Admin)

| Method | Endpoint | Deskripsi |
|--------|----------|-----------|
| GET | `/api/admin/users` | Daftar semua user |
| POST | `/api/admin/user` | Buat user baru |
| DELETE | `/api/admin/user/:id` | Hapus user |

### Contoh Penggunaan API

```bash
# Login
curl -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"secret"}'

# Cek status server (dengan API key)
curl -H "X-API-Key: my-api-key" http://localhost:3000/api/status

# Ambil posisi terakhir device ID 1
curl -H "X-API-Key: my-api-key" http://localhost:3000/api/positions/1/latest

# Ambil posisi hari ini
curl -H "X-API-Key: my-api-key" http://localhost:3000/api/positions/1/today

# Ambil posisi dengan filter waktu
curl -H "X-API-Key: my-api-key" \
  "http://localhost:3000/api/positions/1?from=1718000000000&to=1718100000000&page=1&pageSize=500"

# Buat geofence lingkaran
curl -X POST -H "X-API-Key: my-api-key" \
  -H "Content-Type: application/json" \
  http://localhost:3000/api/geofence \
  -d '{"name":"Kantor","type":"circle","coords":[-6.2088,106.8456],"radius":500,"alertOnExit":true,"alertOnEnter":true}'

# Export CSV
curl -H "X-API-Key: my-api-key" \
  "http://localhost:3000/api/export/csv/1?from=2026-06-01&to=2026-06-30" \
  -o export.csv

# Laporan harian
curl -H "X-API-Key: my-api-key" \
  "http://localhost:3000/api/report/daily?deviceId=1&date=2026-06-17"
```

---

## Konfigurasi FMB130

Untuk menghubungkan perangkat FMB130 ke server ini:

### Via FMB Configurator (USB)

1. Hubungkan FMB130 ke PC via USB
2. Buka **Teltonika FMB Configurator**
3. Masuk ke menu **Settings → Data Protocol**
4. Set:
   - **Protocol:** TCP
   - **Server IP:** IP komputer Anda (cari dengan `ipconfig` di CMD)
   - **Server Port:** 5027
   - **Data Protocol:** Codec 8
5. Set **Data Sending** interval (misal: 30 detik)
6. Save & restart perangkat

### Via SMS Command

Kirim SMS ke nomor SIM card di FMB130:
```
setparam 2004:IP_AND_PORT;SERVER_IP;5027
```
Ganti `SERVER_IP` dengan IP komputer Anda.

### Cek IMEI Perangkat

- Di bodi FMB130 (sticker)
- Atau kirim SMS: `getimei` ke nomor SIM di FMB130

### Port Forwarding (jika FMB130 akses via internet)

Jika FMB130 dan server tidak di jaringan yang sama:
1. Buka port 5027 di router (port forwarding)
2. Atau gunakan layanan tunnel seperti ngrok:
   ```bash
   ngrok tcp 5027
   ```

---

## Struktur File

```
project monitoring gps/
├── admin.html           # Panel admin (manajemen user)
├── car-tracker.html     # Frontend dashboard (peta realtime + tracking)
├── database.js          # Modul database SQLite (schema, CRUD, query)
├── DEPLOY-GUIDE.txt     # Panduan deploy server production
├── .env.example         # Contoh file konfigurasi
├── .gitignore           # File yang diabaikan git
├── package.json         # Dependencies Node.js
├── package-lock.json    # Lockfile dependencies
├── README.md            # Dokumentasi ini
├── server.js            # Backend server (TCP + HTTP + Auth + API)
├── teltonika-parser.js  # Parser protokol Teltonika Codec 8 (CRC32)
├── test-simulator.js    # Simulator FMB130 untuk testing
└── trackdrive.db        # Database SQLite (otomatis dibuat)
```

> **Catatan:** File `.env` tidak di-commit ke repository. Salin dari `.env.example` dan isi nilai yang sesuai.

---

## Arsitektur Sistem

```
┌──────────────────┐
│  Teltonika       │   TCP/5027
│  FMB130          │ ─────────────────────┐
│  (GPS Device)    │   Codec 8 + CRC32    │
└──────────────────┘                       │
                                           ▼
                                    ┌──────────────┐
                                    │  TCP Server  │
                                    │  (server.js) │
                                    │              │
                                    │  - IMEI      │
                                    │    Whitelist  │
                                    │  - Rate      │
                                    │    Limiting  │
                                    └──────┬───────┘
                                           │
                      ┌────────────────────┤
                      ▼                    ▼
              ┌──────────────┐    ┌──────────────┐
              │  Teltonika   │    │  Session     │
              │  Parser      │    │  Store       │
              │  (CRC32 OK)  │    │  (in-memory) │
              └──────┬───────┘    └──────┬───────┘
                     │                    │
                     ▼                    │
              ┌──────────────┐            │
              │  Database    │◄───────────┘
              │  SQLite      │
              │ (trackdrive  │
              │     .db)     │
              └──────┬───────┘
                     │
                     ▼
┌──────────────────┐     HTTP/3000     ┌──────────────┐
│  Browser /       │ ←────────────────→│  HTTP Server │
│  Frontend        │  REST API + Auth  │  (server.js) │
│                  │  (Session Cookie) │              │
│  - Dashboard     │                   │  - API Key   │
│  - Admin Panel   │                   │  - CORS      │
└──────────────────┘                   └──────────────┘

┌──────────────────┐
│  PM2 / NSSM      │  Process Manager
│  (Auto-restart)  │
└──────────────────┘
```

### Alur Koneksi FMB130

```
FMB130 → TCP (Codec 8) → TCP Server → Teltonika Parser (CRC32)
                                              │
                                              ▼
                                     ┌──────────────────┐
                                     │  Validasi IMEI   │
                                     │  (whitelist)     │
                                     └────────┬─────────┘
                                              │
                                              ▼
                                     ┌──────────────────┐
                                     │  Simpan posisi   │
                                     │  ke SQLite DB    │
                                     └────────┬─────────┘
                                              │
                                              ▼
                                     ┌──────────────────┐
                                     │  Auto-Track      │
                                     │  Geofence Check  │
                                     │  Speed Check     │
                                     └──────────────────┘
```

### Alur Autentikasi

```
User → POST /api/auth/login (username + password)
                    │
                    ▼
           ┌─────────────────┐
           │  Cari user di DB │
           │  bcrypt.compare  │
           └────────┬────────┘
                    │
              ┌─────┴─────┐
              │           │
           Berhasil    Gagal → 401
              │
              ▼
   ┌──────────────────┐
   │  Generate token  │
   │  (32-byte hex)   │
   └────────┬─────────┘
            │
            ▼
   ┌──────────────────┐
   │  Set-Cookie:     │
   │  HttpOnly,       │
   │  SameSite=Strict │
   └──────────────────┘
```

---

## Technologi

| Komponen | Teknologi |
|----------|-----------|
| Backend | Node.js (vanilla, tanpa framework) |
| TCP Server | `net` module (Node.js built-in) |
| HTTP Server | `http` module (Node.js built-in) |
| Database | SQLite via `better-sqlite3` |
| Autentikasi | `bcryptjs` + session token (crypto) |
| Cookie | `cookie-parser` |
| Parser GPS | Custom Teltonika Codec 8 + CRC32 |
| Frontend | HTML + CSS + JavaScript (vanilla) |
| Peta | Leaflet.js (via CDN) |

---

## Lisensi

**MIT** — Bebas digunakan, dimodifikasi, dan didistribusikan.

---

## Kontribusi

Silakan buka issue atau pull request di repository ini.

## Kontak

Untuk pertanyaan dan dukungan, hubungi tim pengembang TrackDrive GPS.
