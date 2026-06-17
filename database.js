/**
 * Database module untuk TrackDrive GPS
 * Menggunakan SQLite via better-sqlite3
 *
 * Tabel: devices, positions, tracks, geofences, alerts, users, server_tracks
 *
 * Fitur:
 * - Device management dengan cached last-known position
 * - Position storage dengan indeks optimal
 * - Track management (perjalanan / trip)
 * - Geofencing (circle/polygon) dengan alert system
 * - Multi-user authentication (bcryptjs-compatible)
 * - Server-side track storage (menggantikan IndexedDB)
 * - Daily reports & CSV export
 * - Alert system (speed, offline, geofence, panic, dll.)
 * - Optimized queries (CTE/JOIN alih-alih sub-queries)
 * - Incremental track stats calculation
 */

'use strict';

const Database = require('better-sqlite3');
const path = require('path');

class GPSDatabase {
  constructor(dbPath) {
    this.dbPath = dbPath || path.join(__dirname, 'trackdrive.db');
    this.db = null;
  }

  // ══════════════════════════════════════════════════════════════
  // INISIALISASI & KONEKSI
  // ══════════════════════════════════════════════════════════════

  /**
   * Buka koneksi database dan buat tabel + indeks
   */
  open() {
    this.db = new Database(this.dbPath);

    // Optimasi SQLite untuk write-heavy workload
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('cache_size = -64000'); // 64MB cache
    this.db.pragma('temp_store = MEMORY');
    this.db.pragma('foreign_keys = ON');

    this._createTables();
    this._createIndexes();
    console.log('[DB] Database terbuka:', this.dbPath);
    return this;
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  /**
   * Membuat semua tabel yang dibutuhkan
   */
  _createTables() {
    this.db.exec(`
      -- ══════════════════════════════════════════════════════════
      -- Tabel devices (perangkat GPS)
      -- lat/lng/speed/heading adalah cache posisi terakhir
      -- agar tidak perlu sub-query mahal setiap kali
      -- ══════════════════════════════════════════════════════════
      CREATE TABLE IF NOT EXISTS devices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        imei TEXT UNIQUE NOT NULL,
        name TEXT DEFAULT '',
        plate_number TEXT DEFAULT '',
        lat REAL DEFAULT NULL,
        lng REAL DEFAULT NULL,
        speed INTEGER DEFAULT NULL,
        heading INTEGER DEFAULT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        last_seen TEXT DEFAULT ''
      );

      -- ══════════════════════════════════════════════════════════
      -- Tabel posisi GPS (data mentah dari FMB130)
      -- ══════════════════════════════════════════════════════════
      CREATE TABLE IF NOT EXISTS positions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id INTEGER NOT NULL,
        timestamp TEXT NOT NULL,
        timestamp_ms INTEGER NOT NULL,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        altitude INTEGER DEFAULT 0,
        speed INTEGER DEFAULT 0,
        angle INTEGER DEFAULT 0,
        satellites INTEGER DEFAULT 0,
        priority INTEGER DEFAULT 0,
        ignition INTEGER DEFAULT 0,
        movement INTEGER DEFAULT 0,
        gsm_signal INTEGER DEFAULT 0,
        battery_mv INTEGER DEFAULT 0,
        external_voltage_mv INTEGER DEFAULT 0,
        odometer INTEGER DEFAULT 0,
        trip_odometer INTEGER DEFAULT 0,
        fuel_level INTEGER DEFAULT 0,
        temperature INTEGER DEFAULT 0,
        io_json TEXT DEFAULT '{}',
        raw_json TEXT DEFAULT '{}',
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
      );

      -- ══════════════════════════════════════════════════════════
      -- Tabel tracks (perjalanan / trip dari database lokal)
      -- ══════════════════════════════════════════════════════════
      CREATE TABLE IF NOT EXISTS tracks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        start_time TEXT NOT NULL,
        end_time TEXT DEFAULT '',
        start_lat REAL DEFAULT 0,
        start_lng REAL DEFAULT 0,
        end_lat REAL DEFAULT 0,
        end_lng REAL DEFAULT 0,
        distance_m REAL DEFAULT 0,
        duration_s REAL DEFAULT 0,
        max_speed INTEGER DEFAULT 0,
        avg_speed REAL DEFAULT 0,
        point_count INTEGER DEFAULT 0,
        last_processed_index INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
      );

      -- ══════════════════════════════════════════════════════════
      -- Tabel geofences (area virtual untuk alert)
      -- type: 'circle' atau 'polygon'
      -- device_id: NULL = berlaku untuk semua device
      -- coords: JSON (array of [lat,lng] untuk polygon, atau [lat,lng] untuk center circle)
      -- ══════════════════════════════════════════════════════════
      CREATE TABLE IF NOT EXISTS geofences (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'circle' CHECK(type IN ('circle', 'polygon')),
        coords TEXT DEFAULT '[]',
        radius_m REAL DEFAULT 0,
        active INTEGER DEFAULT 1,
        alert_on_exit INTEGER DEFAULT 1,
        alert_on_enter INTEGER DEFAULT 1,
        device_id INTEGER DEFAULT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE SET NULL
      );

      -- ══════════════════════════════════════════════════════════
      -- Tabel alerts (sistem notifikasi/alert)
      -- type: speed, ignition, battery, offline, geofence, panic
      -- ══════════════════════════════════════════════════════════
      CREATE TABLE IF NOT EXISTS alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id INTEGER NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('speed','ignition','battery','offline','geofence','panic')),
        message TEXT DEFAULT '',
        value REAL DEFAULT 0,
        threshold REAL DEFAULT 0,
        acknowledged INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
      );

      -- ══════════════════════════════════════════════════════════
      -- Tabel users (autentikasi multi-user)
      -- password_hash: bcryptjs hash string
      -- ══════════════════════════════════════════════════════════
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'viewer' CHECK(role IN ('admin', 'viewer')),
        created_at TEXT DEFAULT (datetime('now')),
        last_login TEXT DEFAULT '',
        password_changed INTEGER DEFAULT 0
      );

      -- ══════════════════════════════════════════════════════════
      -- Tabel server_tracks (menyimpan track ke server, menggantikan IndexedDB)
      -- points_json: array of position objects
      -- stats_json: object { distance, maxSpeed, avgSpeed, duration, ... }
      -- ══════════════════════════════════════════════════════════
      CREATE TABLE IF NOT EXISTS server_tracks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        date TEXT NOT NULL,
        points_json TEXT DEFAULT '[]',
        stats_json TEXT DEFAULT '{}',
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
      );
    `);

    // Migration: add password_changed column if missing (C-2)
    try {
      this.db.prepare("SELECT password_changed FROM users LIMIT 1").get();
    } catch (e) {
      this.db.exec("ALTER TABLE users ADD COLUMN password_changed INTEGER DEFAULT 0");
      console.log('[DB] Migrated: added password_changed column to users table');
    }
  }

  /**
   * Membuat semua indeks yang dibutuhkan untuk query performa
   */
  _createIndexes() {
    this.db.exec(`
      -- Indeks devices
      CREATE INDEX IF NOT EXISTS idx_devices_imei ON devices(imei);
      CREATE INDEX IF NOT EXISTS idx_devices_last_seen ON devices(last_seen DESC);

      -- Indeks positions
      CREATE INDEX IF NOT EXISTS idx_positions_device_time ON positions(device_id, timestamp_ms);
      CREATE INDEX IF NOT EXISTS idx_positions_timestamp ON positions(timestamp_ms);
      CREATE INDEX IF NOT EXISTS idx_positions_device_id ON positions(device_id);

      -- Indeks tracks
      CREATE INDEX IF NOT EXISTS idx_tracks_device ON tracks(device_id);
      CREATE INDEX IF NOT EXISTS idx_tracks_start_time ON tracks(start_time);

      -- Indeks geofences
      CREATE INDEX IF NOT EXISTS idx_geofences_active ON geofences(active);
      CREATE INDEX IF NOT EXISTS idx_geofences_device_id ON geofences(device_id);

      -- Indeks alerts
      CREATE INDEX IF NOT EXISTS idx_alerts_device_id ON alerts(device_id);
      CREATE INDEX IF NOT EXISTS idx_alerts_type ON alerts(type);
      CREATE INDEX IF NOT EXISTS idx_alerts_acknowledged ON alerts(acknowledged);
      CREATE INDEX IF NOT EXISTS idx_alerts_created_at ON alerts(created_at);

      -- Indeks users
      CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);

      -- Indeks server_tracks
      CREATE INDEX IF NOT EXISTS idx_server_tracks_device_id ON server_tracks(device_id);
      CREATE INDEX IF NOT EXISTS idx_server_tracks_date ON server_tracks(date);
    `);
  }

  // ══════════════════════════════════════════════════════════════
  // DEVICE OPERATIONS
  // ══════════════════════════════════════════════════════════════

  /**
   * Get atau buat device berdasarkan IMEI
   * @param {string} imei - IMEI perangkat
   * @param {string} name - Nama device (opsional)
   * @returns {Object} device record
   */
  getOrCreateDevice(imei, name) {
    let device = this.db.prepare('SELECT * FROM devices WHERE imei = ?').get(imei);
    if (!device) {
      const stmt = this.db.prepare(
        'INSERT INTO devices (imei, name, last_seen) VALUES (?, ?, datetime(\'now\'))'
      );
      const result = stmt.run(imei, name || 'FMB130-' + imei.slice(-4));
      device = this.db.prepare('SELECT * FROM devices WHERE id = ?').get(result.lastInsertRowid);
      console.log('[DB] Device baru dibuat:', imei, '->', device.name);
    }
    return device;
  }

  /**
   * Update last_seen device
   * @param {number} deviceId
   */
  updateDeviceLastSeen(deviceId) {
    this.db.prepare('UPDATE devices SET last_seen = datetime(\'now\') WHERE id = ?').run(deviceId);
  }

  /**
   * Ambil semua devices dengan last position, total count, max speed
   * OPTIMASI: Menggunakan CTE + LEFT JOIN menggantikan 6 sub-queries
   *
   * @returns {Array} daftar device dengan metadata
   */
  getAllDevices() {
    return this.db.prepare(`
      WITH last_positions AS (
        SELECT
          p.device_id,
          p.latitude AS last_lat,
          p.longitude AS last_lng,
          p.speed AS last_speed,
          p.angle AS last_heading,
          p.timestamp AS last_time,
          p.timestamp_ms AS last_time_ms
        FROM positions p
        INNER JOIN (
          SELECT device_id, MAX(timestamp_ms) AS max_ts
          FROM positions
          GROUP BY device_id
        ) lp ON p.device_id = lp.device_id AND p.timestamp_ms = lp.max_ts
      ),
      device_stats AS (
        SELECT
          device_id,
          COUNT(*) AS total_positions,
          MAX(speed) AS max_speed
        FROM positions
        GROUP BY device_id
      )
      SELECT
        d.*,
        COALESCE(ds.total_positions, 0) AS total_positions,
        COALESCE(ds.max_speed, 0) AS max_speed,
        lp.last_lat,
        lp.last_lng,
        lp.last_speed,
        lp.last_heading,
        lp.last_time,
        lp.last_time_ms
      FROM devices d
      LEFT JOIN device_stats ds ON d.id = ds.device_id
      LEFT JOIN last_positions lp ON d.id = lp.device_id
      ORDER BY d.last_seen DESC
    `).all();
  }

  /**
   * Ambil device berdasarkan ID
   * @param {number} id
   * @returns {Object|undefined}
   */
  getDeviceById(id) {
    return this.db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
  }

  /**
   * Update info device
   * @param {number} id
   * @param {Object} fields - { name, plate_number }
   */
  updateDevice(id, fields) {
    const allowed = ['name', 'plate_number'];
    const sets = [];
    const values = [];
    for (const [k, v] of Object.entries(fields)) {
      if (allowed.includes(k)) {
        sets.push(k + ' = ?');
        values.push(v);
      }
    }
    if (sets.length === 0) return;
    values.push(id);
    this.db.prepare('UPDATE devices SET ' + sets.join(', ') + ' WHERE id = ?').run(...values);
  }

  /**
   * Hapus device berdasarkan ID (serta data terkait via CASCADE)
   * @param {number} id
   */
  deleteDevice(id) {
    this.db.prepare('DELETE FROM devices WHERE id = ?').run(id);
  }

  // ══════════════════════════════════════════════════════════════
  // POSITION OPERATIONS
  // ══════════════════════════════════════════════════════════════

  /**
   * Simpan posisi GPS baru SEKALIGUS update cache lat/lng/speed/heading pada devices.
   * Menggunakan transaksi untuk memastikan atomicity.
   *
   * @param {number} deviceId
   * @param {Object} data - posisi GPS data
   * @returns {number} lastInsertRowid
   */
  savePosition(deviceId, data) {
    const insertPos = this.db.prepare(`
      INSERT INTO positions (
        device_id, timestamp, timestamp_ms, latitude, longitude,
        altitude, speed, angle, satellites, priority,
        ignition, movement, gsm_signal, battery_mv, external_voltage_mv,
        odometer, trip_odometer, fuel_level, temperature,
        io_json, raw_json
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?
      )
    `);

    // Update cached last-known position pada devices table
    const updateDeviceCache = this.db.prepare(`
      UPDATE devices
      SET lat = ?, lng = ?, speed = ?, heading = ?, last_seen = datetime('now')
      WHERE id = ?
    `);

    const lat = data.latitude || 0;
    const lng = data.longitude || 0;
    const speed = data.speed || 0;
    const angle = data.angle || 0;

    // Jalankan dalam transaksi
    const result = this.db.transaction(() => {
      const res = insertPos.run(
        deviceId,
        data.timestamp,
        data.timestampMs,
        lat,
        lng,
        data.altitude || 0,
        speed,
        angle,
        data.satellites || 0,
        data.priority || 0,
        data.ignition || 0,
        data.movement || 0,
        data.gsmSignal || 0,
        data.batteryVoltage || 0,
        data.externalVoltage || 0,
        data.totalOdometer || 0,
        data.tripOdometer || 0,
        data.fuelLevel || 0,
        data.temperature || 0,
        JSON.stringify(data.io || {}),
        JSON.stringify(data)
      );

      updateDeviceCache.run(lat, lng, speed, angle, deviceId);

      return res.lastInsertRowid;
    })();

    return result;
  }

  /**
   * Ambil posisi terakhir device
   * @param {number} deviceId
   * @returns {Object|undefined}
   */
  getLastPosition(deviceId) {
    return this.db.prepare(
      'SELECT * FROM positions WHERE device_id = ? ORDER BY timestamp_ms DESC LIMIT 1'
    ).get(deviceId);
  }

  /**
   * Ambil posisi dalam rentang waktu
   * NOTE: Sort order depends on filters:
   *   - No filter: DESC (latest first, useful for recent position lookups)
   *   - With from/to: ASC (chronological order, for tracks/reports/export)
   * @param {number} deviceId
   * @param {number} fromTime - timestamp_ms awal (opsional)
   * @param {number} toTime - timestamp_ms akhir (opsional)
   * @param {number} limit - batas jumlah data (default 10000)
   * @returns {Array}
   */
  getPositions(deviceId, fromTime, toTime, limit) {
    limit = limit || 10000;
    if (fromTime && toTime) {
      return this.db.prepare(
        'SELECT * FROM positions WHERE device_id = ? AND timestamp_ms >= ? AND timestamp_ms <= ? ORDER BY timestamp_ms ASC LIMIT ?'
      ).all(deviceId, fromTime, toTime, limit);
    } else if (fromTime) {
      return this.db.prepare(
        'SELECT * FROM positions WHERE device_id = ? AND timestamp_ms >= ? ORDER BY timestamp_ms ASC LIMIT ?'
      ).all(deviceId, fromTime, limit);
    } else {
      return this.db.prepare(
        'SELECT * FROM positions WHERE device_id = ? ORDER BY timestamp_ms DESC LIMIT ?'
      ).all(deviceId, limit);
    }
  }

  /**
   * Ambil posisi hari ini
   * @param {number} deviceId
   * @returns {Array}
   */
  getTodayPositions(deviceId) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return this.getPositions(deviceId, today.getTime());
  }

  /**
   * Ambil semua posisi (untuk export)
   * @param {number} deviceId
   * @returns {Array}
   */
  getAllPositions(deviceId) {
    return this.db.prepare(
      'SELECT * FROM positions WHERE device_id = ? ORDER BY timestamp_ms ASC'
    ).all(deviceId);
  }

  /**
   * Hapus posisi lama berdasarkan timestamp_ms
   * @param {number} beforeTimestampMs
   * @returns {number} jumlah row yang dihapus
   */
  deleteOldPositions(beforeTimestampMs) {
    const result = this.db.prepare(
      'DELETE FROM positions WHERE timestamp_ms < ?'
    ).run(beforeTimestampMs);
    return result.changes;
  }

  /**
   * Hapus posisi yang lebih tua dari N hari
   * @param {number} days - jumlah hari yang akan dipertahankan
   * @returns {number} jumlah row yang dihapus
   */
  deleteOldPositionsByDays(days) {
    const cutoffMs = Date.now() - (days * 24 * 60 * 60 * 1000);
    const result = this.db.prepare(
      'DELETE FROM positions WHERE timestamp_ms < ?'
    ).run(cutoffMs);
    return result.changes;
  }

  // ══════════════════════════════════════════════════════════════
  // TRACK OPERATIONS (Local DB)
  // ══════════════════════════════════════════════════════════════

  /**
   * Buat track baru dari device
   * @param {number} deviceId
   * @param {string} name - nama track
   * @returns {number} track id
   */
  createTrack(deviceId, name) {
    const stmt = this.db.prepare(
      'INSERT INTO tracks (device_id, name, start_time) VALUES (?, ?, datetime(\'now\'))'
    );
    const result = stmt.run(deviceId, name);
    return result.lastInsertRowid;
  }

  /**
   * Update statistik track dengan cara INCREMENTAL.
   * Hanya menghitung dari last_processed_index, bukan dari awal.
   *
   * @param {number} trackId
   * @param {number} [fromPointCount] - jika disupply, hanya proses dari index ini
   */
  updateTrackStats(trackId, fromPointCount) {
    const track = this.db.prepare('SELECT * FROM tracks WHERE id = ?').get(trackId);
    if (!track) return;

    const startMs = new Date(track.start_time).getTime();

    // Ambil semua posisi dari waktu mulai track
    const positions = this.db.prepare(
      'SELECT * FROM positions WHERE device_id = ? AND timestamp_ms >= ? ORDER BY timestamp_ms ASC'
    ).all(track.device_id, startMs);

    if (positions.length < 2) return;

    // Tentukan index awal untuk perhitungan incremental
    // Jika fromPointCount disupply, gunakan itu. Jika tidak, gunakan last_processed_index.
    const startIndex = (fromPointCount !== undefined && fromPointCount > 0)
      ? Math.min(fromPointCount, positions.length - 1)
      : (track.last_processed_index || 0);

    // Ambil statistik yang sudah ada dari track
    let distance = track.distance_m || 0;
    let maxSpeed = track.max_speed || 0;
    let totalSpeed = track.avg_speed * (track.point_count || 1);
    let pointCount = positions.length;

    // Hitung incremental dari startIndex
    if (startIndex > 0 && startIndex < positions.length) {
      for (let i = startIndex; i < positions.length; i++) {
        distance += this._haversine(
          positions[i - 1].latitude, positions[i - 1].longitude,
          positions[i].latitude, positions[i].longitude
        );
        if (positions[i].speed > maxSpeed) maxSpeed = positions[i].speed;
        totalSpeed += positions[i].speed;
      }
    } else {
      // Full recalculation (startIndex == 0)
      distance = 0;
      totalSpeed = 0;
      maxSpeed = 0;
      for (let i = 1; i < positions.length; i++) {
        distance += this._haversine(
          positions[i - 1].latitude, positions[i - 1].longitude,
          positions[i].latitude, positions[i].longitude
        );
        if (positions[i].speed > maxSpeed) maxSpeed = positions[i].speed;
        totalSpeed += positions[i].speed;
      }
    }

    const startTime = new Date(positions[0].timestamp).getTime();
    const endTime = new Date(positions[positions.length - 1].timestamp).getTime();
    const duration = (endTime - startTime) / 1000;

    this.db.prepare(`
      UPDATE tracks SET
        end_time = ?,
        start_lat = ?, start_lng = ?,
        end_lat = ?, end_lng = ?,
        distance_m = ?, duration_s = ?,
        max_speed = ?, avg_speed = ?,
        point_count = ?,
        last_processed_index = ?
      WHERE id = ?
    `).run(
      positions[positions.length - 1].timestamp,
      positions[0].latitude, positions[0].longitude,
      positions[positions.length - 1].latitude, positions[positions.length - 1].longitude,
      distance, duration,
      maxSpeed, totalSpeed / positions.length,
      positions.length,
      positions.length,
      trackId
    );
  }

  /**
   * Ambil semua track untuk device
   * @param {number} deviceId
   * @returns {Array}
   */
  getTracks(deviceId) {
    return this.db.prepare(
      'SELECT * FROM tracks WHERE device_id = ? ORDER BY start_time DESC'
    ).all(deviceId);
  }

  /**
   * Ambil satu track berdasarkan ID
   * @param {number} trackId
   * @returns {Object|undefined}
   */
  getTrackById(trackId) {
    return this.db.prepare('SELECT * FROM tracks WHERE id = ?').get(trackId);
  }

  /**
   * Hapus track
   * @param {number} trackId
   */
  deleteTrack(trackId) {
    this.db.prepare('DELETE FROM tracks WHERE id = ?').run(trackId);
  }

  // ══════════════════════════════════════════════════════════════
  // STATISTICS
  // ══════════════════════════════════════════════════════════════

  /**
   * Statistik ringkasan untuk device
   * @param {number} deviceId
   * @returns {Object}
   */
  getDeviceStats(deviceId) {
    const totalPositions = this.db.prepare(
      'SELECT COUNT(*) as cnt FROM positions WHERE device_id = ?'
    ).get(deviceId).cnt;

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const todayPositions = this.db.prepare(
      'SELECT COUNT(*) as cnt FROM positions WHERE device_id = ? AND timestamp_ms >= ?'
    ).get(deviceId, todayStart.getTime()).cnt;

    const maxSpeed = this.db.prepare(
      'SELECT MAX(speed) as max FROM positions WHERE device_id = ?'
    ).get(deviceId).max || 0;

    const totalTracks = this.db.prepare(
      'SELECT COUNT(*) as cnt FROM tracks WHERE device_id = ?'
    ).get(deviceId).cnt;

    const totalDistance = this.db.prepare(
      'SELECT SUM(distance_m) as total FROM tracks WHERE device_id = ?'
    ).get(deviceId).total || 0;

    return {
      totalPositions,
      todayPositions,
      maxSpeed,
      totalTracks,
      totalDistance
    };
  }

  // ══════════════════════════════════════════════════════════════
  // ALERT OPERATIONS
  // ══════════════════════════════════════════════════════════════

  /**
   * Buat alert baru
   * @param {number} deviceId
   * @param {string} type - speed|ignition|battery|offline|geofence|panic
   * @param {string} message
   * @param {number} value - nilai aktual (misal speed saat itu)
   * @param {number} threshold - batas threshold
   * @returns {number} alert id
   */
  createAlert(deviceId, type, message, value, threshold) {
    const stmt = this.db.prepare(`
      INSERT INTO alerts (device_id, type, message, value, threshold)
      VALUES (?, ?, ?, ?, ?)
    `);
    const result = stmt.run(deviceId, type, message || '', value || 0, threshold || 0);
    return result.lastInsertRowid;
  }

  /**
   * Dapatkan alerts untuk device
   * @param {number} deviceId
   * @param {number} limit - jumlah max (default 100)
   * @param {boolean} unacknowledgedOnly - hanya yang belum di-ack (default false)
   * @returns {Array}
   */
  getAlerts(deviceId, limit, unacknowledgedOnly) {
    limit = limit || 100;
    if (unacknowledgedOnly) {
      return this.db.prepare(
        'SELECT a.*, d.name as device_name, d.imei as device_imei FROM alerts a LEFT JOIN devices d ON a.device_id = d.id WHERE a.device_id = ? AND a.acknowledged = 0 ORDER BY a.created_at DESC LIMIT ?'
      ).all(deviceId, limit);
    }
    return this.db.prepare(
      'SELECT a.*, d.name as device_name, d.imei as device_imei FROM alerts a LEFT JOIN devices d ON a.device_id = d.id WHERE a.device_id = ? ORDER BY a.created_at DESC LIMIT ?'
    ).all(deviceId, limit);
  }

  /**
   * Tandai alert sebagai acknowledged
   * @param {number} alertId
   */
  acknowledgeAlert(alertId) {
    this.db.prepare('UPDATE alerts SET acknowledged = 1 WHERE id = ?').run(alertId);
  }

  /**
   * Hapus alert lama yang sudah acknowledged
   * @param {number} days - hapus alert acknowledged yang lebih tua dari N hari
   * @returns {number} jumlah yang dihapus
   */
  deleteOldAlerts(days) {
    const cutoffMs = Date.now() - (days * 24 * 60 * 60 * 1000);
    const cutoffDate = new Date(cutoffMs).toISOString().replace('T', ' ').slice(0, 19);
    const result = this.db.prepare(
      'DELETE FROM alerts WHERE acknowledged = 1 AND created_at < ?'
    ).run(cutoffDate);
    return result.changes;
  }

  /**
   * Cek kecepatan dan buat alert jika melebihi batas
   * @param {number} deviceId
   * @param {number} speed - kecepatan saat ini
   * @param {number} maxSpeed - batas kecepatan
   * @returns {number|null} alert id jika alert dibuat, null jika tidak
   */
  checkSpeedAlert(deviceId, speed, maxSpeed) {
    if (speed > maxSpeed) {
      const msg = `Kecepatan melebihi batas: ${speed} km/h (max: ${maxSpeed} km/h)`;
      return this.createAlert(deviceId, 'speed', msg, speed, maxSpeed);
    }
    return null;
  }

  /**
   * Cek device yang offline dan buat alert
   * Device dianggap offline jika last_seen lebih lama dari timeoutMinutes.
   *
   * @param {number} timeoutMinutes - menit timeout untuk dianggap offline
   * @returns {Array} daftar alert ids yang dibuat
   */
  checkOfflineDevices(timeoutMinutes) {
    const timeoutMs = timeoutMinutes * 60 * 1000;
    const cutoffTime = new Date(Date.now() - timeoutMs).toISOString().replace('T', ' ').slice(0, 19);

    // Cari devices yang last_seen lebih lama dari timeout dan belum punah alert offline unacknowledged
    const offlineDevices = this.db.prepare(`
      SELECT d.id, d.name, d.imei, d.last_seen
      FROM devices d
      WHERE d.last_seen != ''
        AND d.last_seen < ?
        AND NOT EXISTS (
          SELECT 1 FROM alerts a
          WHERE a.device_id = d.id
            AND a.type = 'offline'
            AND a.acknowledged = 0
        )
    `).all(cutoffTime);

    const createdAlerts = [];
    for (const device of offlineDevices) {
      const msg = `Device offline: ${device.name || device.imei} (terakhir terlihat: ${device.last_seen})`;
      const alertId = this.createAlert(device.id, 'offline', msg, 0, timeoutMinutes);
      createdAlerts.push(alertId);
    }
    return createdAlerts;
  }

  // ══════════════════════════════════════════════════════════════
  // GEOFENCE OPERATIONS
  // ══════════════════════════════════════════════════════════════

  /**
   * Dapatkan geofences untuk device (termasuk global/device_id=NULL)
   * @param {number} deviceId
   * @returns {Array}
   */
  getGeofences(deviceId) {
    return this.db.prepare(
      'SELECT * FROM geofences WHERE (device_id IS NULL OR device_id = ?) AND active = 1 ORDER BY created_at DESC'
    ).all(deviceId);
  }

  /**
   * Buat geofence baru
   * @param {string} name - nama geofence
   * @param {string} type - 'circle' atau 'polygon'
   * @param {Array|Object} coords - koordinat (JSON)
   * @param {number} radius - radius dalam meter (untuk circle)
   * @param {boolean} alertOnExit - alert saat keluar area
   * @param {boolean} alertOnEnter - alert saat masuk area
   * @param {number|null} deviceId - NULL untuk global
   * @returns {number} geofence id
   */
  createGeofence(name, type, coords, radius, alertOnExit, alertOnEnter, deviceId) {
    const stmt = this.db.prepare(`
      INSERT INTO geofences (name, type, coords, radius_m, alert_on_exit, alert_on_enter, device_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(
      name,
      type || 'circle',
      JSON.stringify(coords || []),
      radius || 0,
      alertOnExit ? 1 : 0,
      alertOnEnter ? 1 : 0,
      deviceId || null
    );
    return result.lastInsertRowid;
  }

  /**
   * Update geofence
   * @param {number} id
   * @param {Object} fields - { name, type, coords, radius_m, active, alert_on_exit, alert_on_enter, device_id }
   */
  updateGeofence(id, fields) {
    const allowed = ['name', 'type', 'coords', 'radius_m', 'active', 'alert_on_exit', 'alert_on_enter', 'device_id'];
    const sets = [];
    const values = [];
    for (const [k, v] of Object.entries(fields)) {
      if (allowed.includes(k)) {
        if (k === 'coords' && typeof v !== 'string') {
          sets.push(k + ' = ?');
          values.push(JSON.stringify(v));
        } else {
          sets.push(k + ' = ?');
          values.push(v);
        }
      }
    }
    if (sets.length === 0) return;
    values.push(id);
    this.db.prepare('UPDATE geofences SET ' + sets.join(', ') + ' WHERE id = ?').run(...values);
  }

  /**
   * Hapus geofence
   * @param {number} id
   */
  deleteGeofence(id) {
    this.db.prepare('DELETE FROM geofences WHERE id = ?').run(id);
  }

  /**
   * Cek apakah titik berada di dalam geofence (point-in-circle)
   * Hanya mendukung tipe 'circle' untuk pengecekan server-side.
   * Polygon checking membutuhkan library khusus, diimplementasikan sederhana.
   *
   * @param {number} lat - latitude titik
   * @param {number} lng - longitude titik
   * @param {Object} geofence - geofence record dari database
   * @returns {boolean} true jika titik di dalam geofence
   */
  checkGeofence(lat, lng, geofence) {
    if (geofence.type === 'circle') {
      const coords = JSON.parse(geofence.coords || '[]');
      if (coords.length < 2) return false;

      const centerLat = coords[0];
      const centerLng = coords[1];
      const radius = geofence.radius_m || 0;

      const distance = this._haversine(lat, lng, centerLat, centerLng);
      return distance <= radius;
    }

    if (geofence.type === 'polygon') {
      // Ray casting algorithm untuk point-in-polygon
      const coords = JSON.parse(geofence.coords || '[]');
      if (coords.length < 3) return false;

      let inside = false;
      for (let i = 0, j = coords.length - 1; i < coords.length; j = i++) {
        const xi = coords[i][1]; // longitude
        const yi = coords[i][0]; // latitude
        const xj = coords[j][1];
        const yj = coords[j][0];

        const intersect = ((yi > lat) !== (yj > lat)) &&
          (lng < (xj - xi) * (lat - yi) / (yj - yi) + xi);
        if (intersect) inside = !inside;
      }
      return inside;
    }

    return false;
  }

  // ══════════════════════════════════════════════════════════════
  // SERVER TRACKS (menggantikan IndexedDB)
  // ══════════════════════════════════════════════════════════════

  /**
   * Simpan track ke server database
   * @param {number} deviceId
   * @param {string} name - nama track
   * @param {Array} points - array of position objects
   * @param {Object} stats - statistik track { distance, maxSpeed, avgSpeed, duration, ... }
   * @returns {number} server_track id
   */
  saveServerTrack(deviceId, name, points, stats) {
    const stmt = this.db.prepare(`
      INSERT INTO server_tracks (device_id, name, date, points_json, stats_json)
      VALUES (?, ?, ?, ?, ?)
    `);
    const today = new Date().toISOString().slice(0, 10);
    const result = stmt.run(
      deviceId,
      name,
      today,
      JSON.stringify(points || []),
      JSON.stringify(stats || {})
    );
    return result.lastInsertRowid;
  }

  /**
   * Dapatkan semua server tracks untuk device
   * @param {number} deviceId
   * @returns {Array}
   */
  getServerTracks(deviceId) {
    return this.db.prepare(
      'SELECT * FROM server_tracks WHERE device_id = ? ORDER BY date DESC, created_at DESC'
    ).all(deviceId);
  }

  /**
   * Dapatkan satu server track berdasarkan ID
   * @param {number} trackId
   * @returns {Object|undefined}
   */
  getServerTrackById(trackId) {
    return this.db.prepare('SELECT * FROM server_tracks WHERE id = ?').get(trackId);
  }

  /**
   * Hapus server track
   * @param {number} trackId
   */
  deleteServerTrack(trackId) {
    this.db.prepare('DELETE FROM server_tracks WHERE id = ?').run(trackId);
  }

  // ══════════════════════════════════════════════════════════════
  // REPORTS & EXPORT
  // ══════════════════════════════════════════════════════════════

  /**
   * Dapatkan laporan harian untuk device pada tanggal tertentu
   * @param {number} deviceId
   * @param {string} date - tanggal dalam format 'YYYY-MM-DD'
   * @returns {Object} { positionCount, totalDistance, maxSpeed, avgSpeed, startTime, endTime }
   */
  getDailyReport(deviceId, date) {
    const dayStart = new Date(date + 'T00:00:00');
    const dayEnd = new Date(date + 'T23:59:59.999');
    const startMs = dayStart.getTime();
    const endMs = dayEnd.getTime();

    const positions = this.db.prepare(
      'SELECT latitude, longitude, speed, timestamp_ms FROM positions WHERE device_id = ? AND timestamp_ms >= ? AND timestamp_ms <= ? ORDER BY timestamp_ms ASC'
    ).all(deviceId, startMs, endMs);

    if (positions.length === 0) {
      return {
        date: date,
        positionCount: 0,
        totalDistance: 0,
        maxSpeed: 0,
        avgSpeed: 0,
        startTime: null,
        endTime: null
      };
    }

    let totalDistance = 0;
    let maxSpeed = 0;
    let totalSpeed = 0;

    for (let i = 1; i < positions.length; i++) {
      totalDistance += this._haversine(
        positions[i - 1].latitude, positions[i - 1].longitude,
        positions[i].latitude, positions[i].longitude
      );
      if (positions[i].speed > maxSpeed) maxSpeed = positions[i].speed;
      totalSpeed += positions[i].speed;
    }

    return {
      date: date,
      positionCount: positions.length,
      totalDistance: Math.round(totalDistance * 100) / 100,
      maxSpeed: maxSpeed,
      avgSpeed: Math.round((totalSpeed / positions.length) * 100) / 100,
      startTime: positions[0].timestamp_ms,
      endTime: positions[positions.length - 1].timestamp_ms
    };
  }

  /**
   * Dapatkan laporan harian untuk rentang tanggal
   * @param {number} deviceId
   * @param {string} fromDate - format 'YYYY-MM-DD'
   * @param {string} toDate - format 'YYYY-MM-DD'
   * @returns {Array} array of daily reports
   */
  getDailyReportRange(deviceId, fromDate, toDate) {
    const reports = [];
    const current = new Date(fromDate + 'T00:00:00');
    const end = new Date(toDate + 'T00:00:00');

    while (current <= end) {
      const dateStr = current.toISOString().slice(0, 10);
      reports.push(this.getDailyReport(deviceId, dateStr));
      current.setDate(current.getDate() + 1);
    }

    return reports;
  }

  /**
   * Escape a value for CSV output.
   * Wraps values containing commas, double quotes, or newlines in double quotes.
   * Internal double quotes are escaped by doubling them.
   * @param {*} val
   * @returns {string}
   */
  _csvEscape(val) {
    const str = val === null || val === undefined ? '' : String(val);
    if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
      return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
  }

  /**
   * Dapatkan posisi dalam format CSV untuk export
   * @param {number} deviceId
   * @param {string} from - format 'YYYY-MM-DD' atau timestamp_ms
   * @param {string} to - format 'YYYY-MM-DD' atau timestamp_ms
   * @returns {string} CSV formatted string
   */
  getPositionsCSV(deviceId, from, to) {
    let fromMs, toMs;

    // Parse dari/to: bisa berupa tanggal string atau timestamp_ms number
    if (typeof from === 'number') {
      fromMs = from;
    } else {
      fromMs = new Date(from + 'T00:00:00').getTime();
    }
    if (typeof to === 'number') {
      toMs = to;
    } else {
      toMs = new Date(to + 'T23:59:59.999').getTime();
    }

    const positions = this.db.prepare(
      'SELECT * FROM positions WHERE device_id = ? AND timestamp_ms >= ? AND timestamp_ms <= ? ORDER BY timestamp_ms ASC'
    ).all(deviceId, fromMs, toMs);

    // CSV header
    const header = [
      'timestamp',
      'latitude',
      'longitude',
      'altitude',
      'speed',
      'angle',
      'satellites',
      'ignition',
      'movement',
      'gsm_signal',
      'battery_mv',
      'external_voltage_mv',
      'odometer',
      'trip_odometer',
      'fuel_level',
      'temperature'
    ].join(',');

    // CSV rows
    const esc = this._csvEscape.bind(this);
    const rows = positions.map(p => [
      esc(p.timestamp),
      esc(p.latitude),
      esc(p.longitude),
      esc(p.altitude),
      esc(p.speed),
      esc(p.angle),
      esc(p.satellites),
      esc(p.ignition),
      esc(p.movement),
      esc(p.gsm_signal),
      esc(p.battery_mv),
      esc(p.external_voltage_mv),
      esc(p.odometer),
      esc(p.trip_odometer),
      esc(p.fuel_level),
      esc(p.temperature)
    ].join(','));

    return header + '\n' + rows.join('\n');
  }

  // ══════════════════════════════════════════════════════════════
  // USER OPERATIONS (Autentikasi)
  // ══════════════════════════════════════════════════════════════

  /**
   * Register user baru. Password hash harus sudah di-generate
   * menggunakan bcryptjs sebelum dipanggil method ini.
   *
   * @param {string} username
   * @param {string} passwordHash - bcryptjs hash string
   * @param {string} role - 'admin' atau 'viewer'
   * @returns {number} user id
   */
  registerUser(username, passwordHash, role) {
    const stmt = this.db.prepare(
      'INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)'
    );
    const result = stmt.run(username, passwordHash, role || 'viewer');
    return result.lastInsertRowid;
  }

  /**
   * Dapatkan user berdasarkan username
   * @param {string} username
   * @returns {Object|undefined}
   */
  getUser(username) {
    return this.db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  }

  /**
   * Dapatkan user berdasarkan ID
   * @param {number} id
   * @returns {Object|undefined}
   */
  getUserById(id) {
    return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  }

  /**
   * Update last_login timestamp user
   * @param {number} userId
   */
  updateLastLogin(userId) {
    this.db.prepare(
      'UPDATE users SET last_login = datetime(\'now\') WHERE id = ?'
    ).run(userId);
  }

  /**
   * Update user password hash (C-2: change-password endpoint)
   * @param {number} userId
   * @param {string} newPasswordHash - bcryptjs hash string
   */
  updatePassword(userId, newPasswordHash) {
    this.db.prepare(
      'UPDATE users SET password_hash = ? WHERE id = ?'
    ).run(newPasswordHash, userId);
  }

  /**
   * Mark password as changed after first login (C-2)
   * @param {number} userId
   */
  markPasswordChanged(userId) {
    this.db.prepare(
      'UPDATE users SET password_changed = 1 WHERE id = ?'
    ).run(userId);
  }

  /**
   * Dapatkan semua user
   * @returns {Array}
   */
  getAllUsers() {
    return this.db.prepare(
      'SELECT id, username, role, created_at, last_login FROM users ORDER BY created_at DESC'
    ).all();
  }

  /**
   * Hapus user berdasarkan ID
   * @param {number} id
   */
  deleteUser(id) {
    this.db.prepare('DELETE FROM users WHERE id = ?').run(id);
  }

  // ══════════════════════════════════════════════════════════════
  // UTILITY
  // ══════════════════════════════════════════════════════════════

  /**
   * Hitung jarak antara 2 titik menggunakan formula Haversine
   * @param {number} lat1
   * @param {number} lng1
   * @param {number} lat2
   * @param {number} lng2
   * @returns {number} jarak dalam meter
   */
  _haversine(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const r = Math.PI / 180;
    const dLat = (lat2 - lat1) * r;
    const dLng = (lng2 - lng1) * r;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  /**
   * Export semua data device ke JSON
   * @param {number} deviceId
   * @returns {Object}
   */
  exportDeviceData(deviceId) {
    const device = this.getDeviceById(deviceId);
    const positions = this.getAllPositions(deviceId);
    const tracks = this.getTracks(deviceId);
    return { device, positions, tracks };
  }
}

module.exports = GPSDatabase;
