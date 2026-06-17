/**
 * TrackDrive GPS Server
 * TCP server untuk FMB130 + HTTP REST API untuk frontend
 *
 * Jalankan: node server.js
 * Atau:     npm start
 *
 * Environment Variables:
 *   TCP_PORT        - TCP port untuk FMB130 (default: 5027)
 *   TCP_HOST        - TCP bind address (default: 0.0.0.0)
 *   HTTP_PORT       - HTTP port (default: 3000)
 *   HTTP_HOST       - HTTP bind address (default: 0.0.0.0)
 *   DB_PATH         - SQLite database path
 *   API_KEY         - If set, all /api/* routes require X-API-Key header (except /api/auth/*)
 *   ALLOWED_IMEIS   - Comma-separated IMEI whitelist (if set, reject unknown IMEIs on TCP)
 *   CORS_ORIGIN     - If set, only allow this origin. If not, allow all.
 *   SESSION_SECRET  - Secret for session tokens (default: trackdrive-session-secret-change-me)
 */

'use strict';

const net = require('net');
const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');
const TeltonikaParser = require('./teltonika-parser');
const GPSDatabase = require('./database');

// bcryptjs - loaded once at module level
let bcrypt;
try {
  bcrypt = require('bcryptjs');
} catch (e) {
  console.warn('[WARN] bcryptjs not installed — password hashing/verification will fail');
}

// ══════════════════════════════════════════════════════════════════
// CONFIGURATION
// ══════════════════════════════════════════════════════════════════

function safeParseInt(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = parseInt(val, 10);
  return Number.isNaN(n) ? fallback : n;
}

const CONFIG = {
  // TCP Server
  tcpPort: safeParseInt(process.env.TCP_PORT, 5027),
  tcpHost: process.env.TCP_HOST || '0.0.0.0',

  // HTTP Server
  httpPort: safeParseInt(process.env.HTTP_PORT, 3000),
  httpHost: process.env.HTTP_HOST || '0.0.0.0',

  // Database
  dbPath: process.env.DB_PATH || path.join(__dirname, 'trackdrive.db'),

  // Security
  apiKey: process.env.API_KEY || null,
  allowedImeis: process.env.ALLOWED_IMEIS
    ? process.env.ALLOWED_IMEIS.split(',').map(s => s.trim()).filter(Boolean)
    : null,
  corsOrigin: process.env.CORS_ORIGIN || null,
  // sessionSecret is reserved for future use (e.g., signed tokens); current session tokens use crypto.randomBytes
  sessionSecret: process.env.SESSION_SECRET || 'trackdrive-session-secret-change-me',

  // TCP buffer max size: 64KB
  tcpBufferMaxSize: 64 * 1024,

  // HTTP body max size: 1MB
  httpBodyMaxSize: 1024 * 1024,

  // Auto-track
  autoTrack: true,
  trackIdleThreshold: 5 * 60 * 1000, // 5 minutes idle = end track

  // Speed alert threshold (km/h)
  speedAlertThreshold: 120,

  // Cleanup intervals
  cleanupIntervalMs: 6 * 60 * 60 * 1000, // 6 hours
  offlineCheckIntervalMs: 15 * 60 * 1000, // 15 minutes
  offlineTimeoutMinutes: 30,              // device offline after 30 min

  // Rate limiting
  rateLimitApiMax: 100,      // max requests per minute per IP for API
  rateLimitAuthMax: 10,      // max requests per minute per IP for auth
  rateLimitWindowMs: 60000,  // 1 minute window
};

// ══════════════════════════════════════════════════════════════════
// DATABASE
// ══════════════════════════════════════════════════════════════════

const db = new GPSDatabase(CONFIG.dbPath).open();

// ══════════════════════════════════════════════════════════════════
// SESSION MANAGEMENT
// ══════════════════════════════════════════════════════════════════

// In-memory session store: Map<token, { userId, role, expiresAt }>
const sessionStore = new Map();
const SESSION_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours

// Brute force protection: Map<username, { attempts, lockedUntil }>
const loginAttempts = new Map();
const MAX_LOGIN_ATTEMPTS = 10;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

function generateSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

function createSession(userId, role) {
  const token = generateSessionToken();
  sessionStore.set(token, {
    userId,
    role,
    expiresAt: Date.now() + SESSION_EXPIRY_MS,
  });
  return token;
}

function getSession(token) {
  if (!token) return null;
  const session = sessionStore.get(token);
  if (!session) return null;
  if (Date.now() > session.expiresAt) {
    sessionStore.delete(token);
    return null;
  }
  return session;
}

function destroySession(token) {
  sessionStore.delete(token);
}

function extractSessionToken(req) {
  const cookies = parseCookies(req);
  return cookies['trackdrive_session'] || null;
}

// Cleanup expired sessions periodically (every hour)
const sessionCleanupInterval = setInterval(() => {
  const now = Date.now();
  let cleaned = 0;
  for (const [token, session] of sessionStore) {
    if (now > session.expiresAt) {
      sessionStore.delete(token);
      cleaned++;
    }
  }
  if (cleaned > 0) {
    console.log('[SESSION] Cleaned up', cleaned, 'expired sessions');
  }
}, 60 * 60 * 1000);

// ══════════════════════════════════════════════════════════════════
// RATE LIMITER
// ══════════════════════════════════════════════════════════════════

// rateLimitStore: Map<key, { count, resetAt }>
const rateLimitStore = new Map();

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) return forwarded.split(',')[0].trim();
  return req.socket.remoteAddress || '127.0.0.1';
}

function checkRateLimit(ip, max) {
  const now = Date.now();
  const key = ip;
  let entry = rateLimitStore.get(key);

  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + CONFIG.rateLimitWindowMs };
    rateLimitStore.set(key, entry);
  }

  entry.count++;
  return entry.count <= max;
}

// Cleanup rate limit entries periodically
const rateLimitCleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitStore) {
    if (now > entry.resetAt) {
      rateLimitStore.delete(key);
    }
  }
}, 5 * 60 * 1000);

// ══════════════════════════════════════════════════════════════════
// DEVICE STATES (for auto-track)
// ══════════════════════════════════════════════════════════════════

const deviceStates = {}; // { deviceId: { trackId, lastTimestamp, pointCount, lastGeofenceState } }

// Connected TCP clients
const tcpClients = new Map(); // socket -> { imei, deviceId }

// ══════════════════════════════════════════════════════════════════
// BANNER
// ══════════════════════════════════════════════════════════════════

console.log('');
console.log('╔══════════════════════════════════════════════════╗');
console.log('║        TRACKDRIVE GPS SERVER v2.0                ║');
console.log('╚══════════════════════════════════════════════════╝');
console.log('');
console.log('[CONFIG] API Key auth:', CONFIG.apiKey ? 'ENABLED' : 'DISABLED (dev mode)');
console.log('[CONFIG] IMEI whitelist:', CONFIG.allowedImeis ? CONFIG.allowedImeis.join(', ') : 'DISABLED (accept all)');
console.log('[CONFIG] CORS origin:', CONFIG.corsOrigin || 'ALLOW ALL');

// ══════════════════════════════════════════════════════════════════
// AUTO-CREATE DEFAULT ADMIN USER (first-time setup)
// ══════════════════════════════════════════════════════════════════
(function ensureAdminUser() {
  const existingUsers = db.getAllUsers();
  if (existingUsers.length === 0) {
    try {
      if (!bcrypt) throw new Error('bcryptjs not installed');
      const hash = bcrypt.hashSync('admin', 10);
      db.registerUser('admin', hash, 'admin');
      console.log('[AUTH] ✓ Default admin user created: admin / admin');
      console.log('[AUTH] ⚠ GANTI PASSWORD SETELAH LOGIN PERTAMA!');
    } catch (e) {
      console.error('[AUTH] Failed to create default admin:', e.message);
    }
  } else {
    console.log('[AUTH] Users exist:', existingUsers.length, 'user(s)');
  }
})();
console.log('[CONFIG] Speed alert threshold:', CONFIG.speedAlertThreshold, 'km/h');
console.log('');

// ══════════════════════════════════════════════════════════════════
// GEOFENCE & ALERT CHECKING
// ══════════════════════════════════════════════════════════════════

/**
 * Check if there's an unacknowledged speed alert for this device in the last 5 minutes
 * @param {number} deviceId
 * @returns {boolean} true if a recent speed alert exists
 */
function checkRecentSpeedAlert(deviceId) {
  try {
    const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
    const result = db.db.prepare(
      "SELECT 1 FROM alerts WHERE device_id = ? AND type = 'speed' AND acknowledged = 0 AND created_at > ? LIMIT 1"
    ).get(deviceId, fiveMinAgo);
    return !!result;
  } catch (err) {
    return false;
  }
}

/**
 * Check speed alert for a GPS position
 */
function checkSpeedAlertForPosition(deviceId, record) {
  try {
    if (record.speed > CONFIG.speedAlertThreshold) {
      // Cooldown: skip if an unacknowledged speed alert already exists for this device in the last 5 minutes
      if (checkRecentSpeedAlert(deviceId)) return;
      const alertId = db.checkSpeedAlert(deviceId, record.speed, CONFIG.speedAlertThreshold);
      if (alertId) {
        console.log('[ALERT] Speed alert created for device', deviceId, ':', record.speed, 'km/h');
      }
    }
  } catch (err) {
    console.error('[ALERT] Error checking speed alert:', err.message);
  }
}

/**
 * Check geofences for a GPS position
 */
function checkGeofencesForPosition(deviceId, record) {
  try {
    const geofences = db.getGeofences(deviceId);
    const state = deviceStates[deviceId] || {};

    for (const geofence of geofences) {
      const isInside = db.checkGeofence(record.latitude, record.longitude, geofence);
      const prevState = state.lastGeofenceState && state.lastGeofenceState[geofence.id];

      if (prevState === undefined) {
        // First time seeing this geofence for this device — initialize state
        if (!state.lastGeofenceState) state.lastGeofenceState = {};
        state.lastGeofenceState[geofence.id] = isInside;
        continue;
      }

      // Detect transitions
      if (prevState && !isInside && geofence.alert_on_exit) {
        // Exited geofence
        const msg = `Device keluar dari geofence "${geofence.name}"`;
        const alertId = db.createAlert(deviceId, 'geofence', msg, 0, 0);
        if (alertId) {
          console.log('[ALERT] Geofence exit alert:', msg);
        }
      }

      if (!prevState && isInside && geofence.alert_on_enter) {
        // Entered geofence
        const msg = `Device masuk ke geofence "${geofence.name}"`;
        const alertId = db.createAlert(deviceId, 'geofence', msg, 0, 0);
        if (alertId) {
          console.log('[ALERT] Geofence enter alert:', msg);
        }
      }

      state.lastGeofenceState[geofence.id] = isInside;
    }
  } catch (err) {
    console.error('[ALERT] Error checking geofences:', err.message);
  }
}

// ══════════════════════════════════════════════════════════════════
// AUTO-TRACK
// ══════════════════════════════════════════════════════════════════

function handleAutoTrack(deviceId, record) {
  const state = deviceStates[deviceId] || {};

  // If there's an active track
  if (state.trackId) {
    // Check if device has been idle too long
    if (state.lastTimestamp && (record.timestampMs - state.lastTimestamp) > CONFIG.trackIdleThreshold) {
      closeAutoTrack(deviceId);
    }
  }

  // Create new track if none active
  if (!state.trackId) {
    const trackName = 'Trip ' + new Date(record.timestampMs).toLocaleString('id-ID', {
      day: '2-digit', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit',
    });
    state.trackId = db.createTrack(deviceId, trackName);
    state.pointCount = 0;
    console.log('[TRACK] Track baru dimulai:', trackName);
  }

  state.lastTimestamp = record.timestampMs;
  state.pointCount = (state.pointCount || 0) + 1;

  // Update stats every 10 points
  if (state.pointCount % 10 === 0) {
    db.updateTrackStats(state.trackId);
  }

  deviceStates[deviceId] = state;
}

function closeAutoTrack(deviceId) {
  const state = deviceStates[deviceId];
  if (state && state.trackId) {
    db.updateTrackStats(state.trackId);
    const track = db.getTrackById(state.trackId);
    if (track) {
      console.log('[TRACK] Track ditutup:', track.name,
        '| Jarak:', Math.round(track.distance_m) + 'm',
        '| Titik:', track.point_count);
    }
    state.trackId = null;
  }
}

// ══════════════════════════════════════════════════════════════════
// TCP SERVER (FMB130)
// ══════════════════════════════════════════════════════════════════

const tcpServer = net.createServer((socket) => {
  const clientAddr = socket.remoteAddress + ':' + socket.remotePort;
  console.log('[TCP] Koneksi baru dari', clientAddr);

  let handshakeDone = false;
  let deviceId = null;
  let imei = null;
  let buffer = Buffer.alloc(0);

  socket.on('data', (data) => {
    buffer = Buffer.concat([buffer, data]);

    // ── Buffer Size Limit (64KB) ──
    if (buffer.length > CONFIG.tcpBufferMaxSize) {
      console.warn('[TCP] Buffer overflow dari', clientAddr, '(', imei || 'unknown', ') — disconnecting');
      socket.destroy();
      return;
    }

    try {
      if (!handshakeDone) {
        // ── IMEI HANDSHAKE ──
        const parsedIMEI = TeltonikaParser.parseIMEI(buffer);
        if (parsedIMEI) {
          imei = parsedIMEI;

          // ── IMEI Whitelist Check ──
          if (CONFIG.allowedImeis && !CONFIG.allowedImeis.includes(imei)) {
            console.warn('[TCP] IMEI tidak di-whitelist:', imei, '— menolak koneksi');
            socket.write(TeltonikaParser.imeiResponse(false));
            socket.destroy();
            return;
          }

          const device = db.getOrCreateDevice(imei);
          deviceId = device.id;
          deviceStates[deviceId] = deviceStates[deviceId] || {};

          // Send ACK
          socket.write(TeltonikaParser.imeiResponse(true));
          handshakeDone = true;
          buffer = Buffer.alloc(0);

          tcpClients.set(socket, { imei, deviceId });
          console.log('[TCP] ✓ IMEI:', imei, '| Device:', device.name, '| ID:', deviceId);
        }
      } else {
        // ── DATA PACKETS ──
        // FMB130 can send multiple packets at once
        // Each packet: [4 preamble][4 dataLen][data...][4 CRC]
        while (buffer.length >= 12) {
          // Check preamble
          if (buffer.readUInt32BE(0) !== 0x00000000) {
            // Try to resync — find next preamble
            let found = false;
            for (let i = 1; i <= buffer.length - 4; i++) {
              if (buffer.readUInt32BE(i) === 0x00000000) {
                buffer = buffer.slice(i);
                found = true;
                break;
              }
            }
            if (!found) { buffer = Buffer.alloc(0); break; }
            continue;
          }

          const dataLen = buffer.readUInt32BE(4);
          const packetLen = 4 + 4 + dataLen + 4; // preamble + dataLen + data + CRC

          if (buffer.length < packetLen) break; // Not enough data yet

          const packetBuf = buffer.slice(0, packetLen);
          buffer = buffer.slice(packetLen);

          const parsed = TeltonikaParser.parseData(packetBuf);
          if (parsed && parsed.records.length > 0) {
            // Save every record to database
            for (const record of parsed.records) {
              db.savePosition(deviceId, record);
              db.updateDeviceLastSeen(deviceId);

              // Auto-track
              if (CONFIG.autoTrack) {
                handleAutoTrack(deviceId, record);
              }

              // Check speed alert
              checkSpeedAlertForPosition(deviceId, record);

              // Check geofences
              checkGeofencesForPosition(deviceId, record);

              console.log(
                '[GPS]', imei,
                '|', record.latitude.toFixed(6), record.longitude.toFixed(6),
                '|', record.speed, 'km/h',
                '| Sat:', record.satellites,
                '| Ign:', record.ignition ? 'ON' : 'OFF'
              );
            }

            // Send ACK to FMB130 (number of records received)
            const ackBuf = Buffer.alloc(4);
            ackBuf.writeUInt32BE(parsed.recordCount, 0);
            socket.write(ackBuf);
          } else {
            console.log('[TCP] ⚠ Gagal parse packet dari', imei);
            // Send NACK
            const nackBuf = Buffer.alloc(4);
            nackBuf.writeUInt32BE(0, 0);
            socket.write(nackBuf);
          }
        }
      }
    } catch (err) {
      console.error('[TCP] Error parsing data:', err.message);
    }
  });

  socket.on('close', () => {
    console.log('[TCP] Koneksi ditutup:', clientAddr, imei ? '(' + imei + ')' : '');
    tcpClients.delete(socket);
    // Close active track
    if (deviceId && deviceStates[deviceId] && deviceStates[deviceId].trackId) {
      closeAutoTrack(deviceId);
    }
  });

  socket.on('error', (err) => {
    if (err.code !== 'ECONNRESET') {
      console.error('[TCP] Socket error:', err.message);
    }
    tcpClients.delete(socket);
  });

  // Timeout: close if no data for 5 minutes
  socket.setTimeout(5 * 60 * 1000);
  socket.on('timeout', () => {
    console.log('[TCP] Timeout, menutup koneksi:', clientAddr);
    socket.destroy();
  });
});

tcpServer.listen(CONFIG.tcpPort, CONFIG.tcpHost, () => {
  console.log('[TCP] Server listening on', CONFIG.tcpHost + ':' + CONFIG.tcpPort);
  console.log('[TCP] Menunggu koneksi dari perangkat FMB130...');
});

tcpServer.on('error', (err) => {
  console.error('[TCP] Server error:', err.message);
});

// ══════════════════════════════════════════════════════════════════
// HTTP HELPER FUNCTIONS
// ══════════════════════════════════════════════════════════════════

function jsonRes(res, statusCode, data) {
  res.writeHead(statusCode);
  res.end(JSON.stringify(data, null, 2));
}

function serveFile(res, filePath, contentType) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(500);
      res.end('Error reading file');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType + '; charset=utf-8' });
    res.end(data);
  });
}

/**
 * Read request body with size limit
 */
function readBody(req, callback) {
  let body = '';
  let totalSize = 0;

  req.on('data', (chunk) => {
    totalSize += chunk.length;
    if (totalSize > CONFIG.httpBodyMaxSize) {
      req.destroy();
      callback(new Error('Body too large'), null);
      return;
    }
    body += chunk.toString();
  });

  req.on('end', () => {
    callback(null, body);
  });

  req.on('error', (err) => {
    callback(err, null);
  });
}

/**
 * Parse cookie header into object
 */
function parseCookies(req) {
  const cookieHeader = req.headers.cookie || '';
  const cookies = {};
  cookieHeader.split(';').forEach(c => {
    const [key, ...val] = c.split('=');
    if (key) cookies[key.trim()] = val.join('=').trim();
  });
  return cookies;
}

/**
 * Get session from request (cookie-based)
 */
function getSessionFromRequest(req) {
  const cookies = parseCookies(req);
  const token = cookies['trackdrive_session'];
  return getSession(token);
}

/**
 * Require authenticated session — returns session or sends 401
 */
function requireAuth(req, res) {
  const session = getSessionFromRequest(req);
  if (!session) {
    jsonRes(res, 401, { success: false, error: 'Authentication required' });
    return null;
  }
  return session;
}

/**
 * Require admin role — returns session or sends 403
 */
function requireAdmin(req, res) {
  const session = requireAuth(req, res);
  if (!session) return null;
  if (session.role !== 'admin') {
    jsonRes(res, 403, { success: false, error: 'Admin access required' });
    return null;
  }
  return session;
}

/**
 * Check if IMEI is allowed (returns boolean)
 */
function isImeiAllowed(imei) {
  if (!CONFIG.allowedImeis) return true;
  return CONFIG.allowedImeis.includes(imei);
}

/**
 * Set CORS headers based on config
 */
function setCorsHeaders(req, res) {
  const origin = CONFIG.corsOrigin || req.headers.origin || '*';
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key, Authorization');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
}

/**
 * Add security headers to response (H-3)
 */
function addSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline' https://unpkg.com; style-src 'self' 'unsafe-inline' https://unpkg.com https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self'");
}

// ══════════════════════════════════════════════════════════════════
// HTTP REST API SERVER
// ══════════════════════════════════════════════════════════════════

const httpServer = http.createServer((req, res) => {
  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;
  const query = parsedUrl.query;
  const method = req.method;
  const clientIp = getClientIp(req);

  // ── CORS + Security Headers (H-3) ──
  setCorsHeaders(req, res);
  addSecurityHeaders(res);

  if (method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // ── Serve static files ──
  if (pathname === '/' || pathname === '/index.html') {
    serveFile(res, path.join(__dirname, 'car-tracker.html'), 'text/html');
    return;
  }

  if (pathname === '/admin') {
    const session = getSessionFromRequest(req);
    if (!session) {
      res.writeHead(302, { 'Location': '/admin.html' });
      res.end();
      return;
    }
    serveFile(res, path.join(__dirname, 'admin.html'), 'text/html');
    return;
  }

  // H-1: Protect admin.html with auth check
  if (pathname === '/admin.html') {
    const adminSession = getSessionFromRequest(req);
    if (!adminSession) {
      res.writeHead(302, { 'Location': '/' });
      res.end();
      return;
    }
    serveFile(res, path.join(__dirname, 'admin.html'), 'text/html');
    return;
  }

  // ── API ROUTES ──
  if (pathname.startsWith('/api/')) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    try {
      // ══════════════════════════════════════════════════════════
      // AUTH endpoints (no API key required, rate limited)
      // ══════════════════════════════════════════════════════════

      // Rate limit for auth
      if (pathname.startsWith('/api/auth/')) {
        if (!checkRateLimit('auth:' + clientIp, CONFIG.rateLimitAuthMax)) {
          jsonRes(res, 429, { success: false, error: 'Rate limit exceeded for auth endpoints' });
          return;
        }

        // POST /api/auth/login
        if (pathname === '/api/auth/login' && method === 'POST') {
          readBody(req, (err, body) => {
            if (err) {
              jsonRes(res, 400, { success: false, error: err.message });
              return;
            }
            try {
              const { username, password } = JSON.parse(body);
              if (!username || !password) {
                jsonRes(res, 400, { success: false, error: 'Username and password required' });
                return;
              }

              // C-2: Brute force protection — check lockout
              const attemptEntry = loginAttempts.get(username);
              if (attemptEntry && attemptEntry.lockedUntil > Date.now()) {
                const remainingSec = Math.ceil((attemptEntry.lockedUntil - Date.now()) / 1000);
                jsonRes(res, 429, { success: false, error: 'Too many failed attempts. Try again in ' + remainingSec + ' seconds.' });
                return;
              }

              const user = db.getUser(username);
              if (!user) {
                // C-2: Track failed attempt even for non-existent users (use username as key)
                const entry = loginAttempts.get(username) || { attempts: 0, lockedUntil: 0 };
                entry.attempts++;
                if (entry.attempts >= MAX_LOGIN_ATTEMPTS) {
                  entry.lockedUntil = Date.now() + LOGIN_LOCKOUT_MS;
                }
                loginAttempts.set(username, entry);
                jsonRes(res, 401, { success: false, error: 'Invalid credentials' });
                return;
              }

              // Compare password using bcryptjs-compatible hash comparison
              if (!bcrypt) {
                jsonRes(res, 500, { success: false, error: 'bcryptjs not installed' });
                return;
              }
              const valid = bcrypt.compareSync(password, user.password_hash);
              if (!valid) {
                // C-2: Track failed attempt
                const entry = loginAttempts.get(username) || { attempts: 0, lockedUntil: 0 };
                entry.attempts++;
                if (entry.attempts >= MAX_LOGIN_ATTEMPTS) {
                  entry.lockedUntil = Date.now() + LOGIN_LOCKOUT_MS;
                }
                loginAttempts.set(username, entry);
                jsonRes(res, 401, { success: false, error: 'Invalid credentials' });
                return;
              }

              // C-2: Clear failed attempts on successful login
              loginAttempts.delete(username);

              // C-2: Check if first login (password not yet changed from default)
              const mustChangePassword = !user.password_changed;

              const token = createSession(user.id, user.role);
              db.updateLastLogin(user.id);

              res.setHeader('Set-Cookie',
                'trackdrive_session=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + Math.floor(SESSION_EXPIRY_MS / 1000)
              );
              jsonRes(res, 200, {
                success: true,
                data: {
                  user: { id: user.id, username: user.username, role: user.role },
                  token: token,
                  must_change_password: mustChangePassword,
                },
              });
              console.log('[AUTH] User logged in:', user.username, '(' + user.role + ')');
            } catch (e) {
              jsonRes(res, 400, { success: false, error: 'Invalid JSON' });
            }
          });
          return;
        }

        // POST /api/auth/logout
        if (pathname === '/api/auth/logout' && method === 'POST') {
          const token = extractSessionToken(req);
          if (token) destroySession(token);
          res.setHeader('Set-Cookie',
            'trackdrive_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'
          );
          jsonRes(res, 200, { success: true });
          console.log('[AUTH] User logged out');
          return;
        }

        // GET /api/auth/me
        if (pathname === '/api/auth/me' && method === 'GET') {
          const session = getSessionFromRequest(req);
          if (!session) {
            jsonRes(res, 401, { success: false, error: 'Not authenticated' });
            return;
          }
          const user = db.getUserById(session.userId);
          if (!user) {
            jsonRes(res, 401, { success: false, error: 'User not found' });
            return;
          }
          jsonRes(res, 200, {
            success: true,
            data: { id: user.id, username: user.username, role: user.role, last_login: user.last_login },
          });
          return;
        }

        // POST /api/auth/change-password (C-2)
        if (pathname === '/api/auth/change-password' && method === 'POST') {
          const session = getSessionFromRequest(req);
          if (!session) {
            jsonRes(res, 401, { success: false, error: 'Authentication required' });
            return;
          }
          readBody(req, (err, body) => {
            if (err) {
              jsonRes(res, 400, { success: false, error: err.message });
              return;
            }
            try {
              const { currentPassword, newPassword } = JSON.parse(body);
              if (!currentPassword || !newPassword) {
                jsonRes(res, 400, { success: false, error: 'currentPassword and newPassword required' });
                return;
              }
              if (newPassword.length < 6) {
                jsonRes(res, 400, { success: false, error: 'New password must be at least 6 characters' });
                return;
              }
              const user = db.getUserById(session.userId);
              if (!user) {
                jsonRes(res, 401, { success: false, error: 'User not found' });
                return;
              }
              if (!bcrypt) {
                jsonRes(res, 500, { success: false, error: 'bcryptjs not installed' });
                return;
              }
              const valid = bcrypt.compareSync(currentPassword, user.password_hash);
              if (!valid) {
                jsonRes(res, 401, { success: false, error: 'Current password is incorrect' });
                return;
              }
              const newHash = bcrypt.hashSync(newPassword, 10);
              db.updatePassword(user.id, newHash);
              db.markPasswordChanged(user.id);
              jsonRes(res, 200, { success: true, message: 'Password changed successfully' });
              console.log('[AUTH] Password changed for user:', user.username);
            } catch (e) {
              jsonRes(res, 400, { success: false, error: 'Invalid JSON' });
            }
          });
          return;
        }
      }

      // ══════════════════════════════════════════════════════════
      // API KEY CHECK (for all /api/* except /api/auth/*)
      // ══════════════════════════════════════════════════════════

      if (CONFIG.apiKey) {
        const headerKey = req.headers['x-api-key'];
        if (headerKey !== CONFIG.apiKey) {
          jsonRes(res, 401, { success: false, error: 'Invalid or missing API key' });
          return;
        }
      } else {
        // C-1: When no API_KEY configured, require valid session for all /api/* 
        // except /api/auth/* and /api/status
        if (!pathname.startsWith('/api/auth/') && pathname !== '/api/status') {
          const session = getSessionFromRequest(req);
          if (!session) {
            jsonRes(res, 401, { success: false, error: 'Authentication required' });
            return;
          }
        }
      }

      // ── Rate limit for API ──
      if (!checkRateLimit('api:' + clientIp, CONFIG.rateLimitApiMax)) {
        jsonRes(res, 429, { success: false, error: 'Rate limit exceeded' });
        return;
      }

      // ══════════════════════════════════════════════════════════
      // SERVER-SIDE TRACK MANAGEMENT
      // ══════════════════════════════════════════════════════════

      // GET /api/server-tracks — list all server tracks (no device filter)
      if (pathname === '/api/server-tracks' && method === 'GET') {
        const allTracks = db.db.prepare('SELECT * FROM server_tracks ORDER BY created_at DESC').all();
        const parsed = allTracks.map(t => {
          const row = { ...t };
          try { row.stats = JSON.parse(row.stats_json || '{}'); } catch (e) { row.stats = {}; }
          try { row.points = JSON.parse(row.points_json || '[]'); } catch (e) { row.points = []; }
          delete row.stats_json;
          delete row.points_json;
          return row;
        });
        jsonRes(res, 200, { success: true, data: parsed });
        return;
      }

      // GET /api/server-tracks/:deviceId — list tracks for device
      const serverTracksMatch = pathname.match(/^\/api\/server-tracks\/(\d+)$/);
      if (serverTracksMatch && method === 'GET') {
        const deviceId = parseInt(serverTracksMatch[1]);
        if (Number.isNaN(deviceId)) {
          jsonRes(res, 400, { success: false, error: 'Invalid device ID' });
          return;
        }
        const tracks = db.getServerTracks(deviceId);
        const parsed = tracks.map(t => {
          const row = { ...t };
          try { row.stats = JSON.parse(row.stats_json || '{}'); } catch (e) { row.stats = {}; }
          try { row.points = JSON.parse(row.points_json || '[]'); } catch (e) { row.points = []; }
          delete row.stats_json;
          delete row.points_json;
          return row;
        });
        jsonRes(res, 200, { success: true, data: parsed });
        return;
      }

      // GET /api/server-track/:trackId — get track with positions
      const serverTrackDetailMatch = pathname.match(/^\/api\/server-track\/(\d+)$/);
      if (serverTrackDetailMatch && method === 'GET') {
        const trackId = parseInt(serverTrackDetailMatch[1]);
        if (Number.isNaN(trackId)) {
          jsonRes(res, 400, { success: false, error: 'Invalid track ID' });
          return;
        }
        const track = db.getServerTrackById(trackId);
        if (!track) {
          jsonRes(res, 404, { success: false, error: 'Track not found' });
          return;
        }
        // Parse JSON fields
        const result = { ...track };
        try { result.points = JSON.parse(track.points_json || '[]'); } catch (e) { result.points = []; }
        try { result.stats = JSON.parse(track.stats_json || '{}'); } catch (e) { result.stats = {}; }
        delete result.points_json;
        delete result.stats_json;
        jsonRes(res, 200, { success: true, data: result });
        return;
      }

      // POST /api/server-track — save track
      if (pathname === '/api/server-track' && method === 'POST') {
        readBody(req, (err, body) => {
          if (err) {
            jsonRes(res, 400, { success: false, error: err.message });
            return;
          }
          try {
            const { deviceId, name, points, stats } = JSON.parse(body);
            if (!deviceId || !name) {
              jsonRes(res, 400, { success: false, error: 'deviceId and name required' });
              return;
            }
            const id = db.saveServerTrack(deviceId, name, points || [], stats || {});
            jsonRes(res, 200, { success: true, data: { id } });
            console.log('[SERVER-TRACK] Track saved:', name, 'for device', deviceId);
          } catch (e) {
            jsonRes(res, 400, { success: false, error: 'Invalid JSON' });
          }
        });
        return;
      }

      // DELETE /api/server-track/:trackId
      if (serverTrackDetailMatch && method === 'DELETE') {
        const trackId = parseInt(serverTrackDetailMatch[1]);
        if (Number.isNaN(trackId)) {
          jsonRes(res, 400, { success: false, error: 'Invalid track ID' });
          return;
        }
        db.deleteServerTrack(trackId);
        jsonRes(res, 200, { success: true });
        console.log('[SERVER-TRACK] Track deleted:', trackId);
        return;
      }

      // ══════════════════════════════════════════════════════════
      // GEOFENCING
      // ══════════════════════════════════════════════════════════

      // GET /api/geofences?deviceId=X
      if (pathname === '/api/geofences' && method === 'GET') {
        const deviceId = query.deviceId ? parseInt(query.deviceId) : null;
        let geofences;
        if (deviceId && !Number.isNaN(deviceId)) {
          geofences = db.getGeofences(deviceId);
        } else {
          geofences = db.db.prepare('SELECT * FROM geofences ORDER BY created_at DESC').all();
        }
        // Parse coords JSON for each geofence
        const result = geofences.map(g => {
          const parsed = { ...g };
          try { parsed.coords = JSON.parse(g.coords || '[]'); } catch (e) { parsed.coords = []; }
          return parsed;
        });
        jsonRes(res, 200, { success: true, data: result });
        return;
      }

      // POST /api/geofence — create geofence
      if (pathname === '/api/geofence' && method === 'POST') {
        readBody(req, (err, body) => {
          if (err) {
            jsonRes(res, 400, { success: false, error: err.message });
            return;
          }
          try {
            const { name, type, coords, radius, alertOnExit, alertOnEnter, deviceId } = JSON.parse(body);
            if (!name) {
              jsonRes(res, 400, { success: false, error: 'name required' });
              return;
            }
            const id = db.createGeofence(name, type, coords, radius, alertOnExit, alertOnEnter, deviceId);
            jsonRes(res, 200, { success: true, data: { id } });
            console.log('[GEOFENCE] Geofence created:', name, '(' + (type || 'circle') + ')');
          } catch (e) {
            jsonRes(res, 400, { success: false, error: 'Invalid JSON' });
          }
        });
        return;
      }

      // PUT /api/geofence/:id — update geofence
      const geofenceMatch = pathname.match(/^\/api\/geofence\/(\d+)$/);
      if (geofenceMatch && method === 'PUT') {
        const id = parseInt(geofenceMatch[1]);
        if (Number.isNaN(id)) {
          jsonRes(res, 400, { success: false, error: 'Invalid geofence ID' });
          return;
        }
        readBody(req, (err, body) => {
          if (err) {
            jsonRes(res, 400, { success: false, error: err.message });
            return;
          }
          try {
            const fields = JSON.parse(body);
            db.updateGeofence(id, fields);
            jsonRes(res, 200, { success: true });
            console.log('[GEOFENCE] Geofence updated:', id);
          } catch (e) {
            jsonRes(res, 400, { success: false, error: 'Invalid JSON' });
          }
        });
        return;
      }

      // DELETE /api/geofence/:id
      if (geofenceMatch && method === 'DELETE') {
        const id = parseInt(geofenceMatch[1]);
        if (Number.isNaN(id)) {
          jsonRes(res, 400, { success: false, error: 'Invalid geofence ID' });
          return;
        }
        db.deleteGeofence(id);
        jsonRes(res, 200, { success: true });
        console.log('[GEOFENCE] Geofence deleted:', id);
        return;
      }

      // ══════════════════════════════════════════════════════════
      // ALERTS
      // ══════════════════════════════════════════════════════════

      // GET /api/alerts/count — count unacknowledged alerts per device
      if (pathname === '/api/alerts/count' && method === 'GET') {
        const counts = db.db.prepare(`
          SELECT d.id as device_id, d.name as device_name, d.imei, COUNT(a.id) as unacknowledged_count
          FROM devices d
          LEFT JOIN alerts a ON a.device_id = d.id AND a.acknowledged = 0
          GROUP BY d.id
          ORDER BY unacknowledged_count DESC
        `).all();
        jsonRes(res, 200, { success: true, data: counts });
        return;
      }

      // GET /api/alerts?deviceId=X&unacknowledged=true&limit=50
      if (pathname === '/api/alerts' && method === 'GET') {
        const deviceId = query.deviceId ? parseInt(query.deviceId) : null;
        const unacknowledgedOnly = query.unacknowledged === 'true';
        const limit = query.limit ? parseInt(query.limit) : 50;

        if (Number.isNaN(limit)) {
          jsonRes(res, 400, { success: false, error: 'Invalid limit' });
          return;
        }

        let alerts;
        if (deviceId && !Number.isNaN(deviceId)) {
          alerts = db.getAlerts(deviceId, limit, unacknowledgedOnly);
        } else {
          // Get all alerts (no device filter)
          if (unacknowledgedOnly) {
            alerts = db.db.prepare(
              'SELECT a.*, d.name as device_name, d.imei as device_imei FROM alerts a LEFT JOIN devices d ON a.device_id = d.id WHERE a.acknowledged = 0 ORDER BY a.created_at DESC LIMIT ?'
            ).all(limit);
          } else {
            alerts = db.db.prepare(
              'SELECT a.*, d.name as device_name, d.imei as device_imei FROM alerts a LEFT JOIN devices d ON a.device_id = d.id ORDER BY a.created_at DESC LIMIT ?'
            ).all(limit);
          }
        }
        jsonRes(res, 200, { success: true, data: alerts });
        return;
      }

      // PUT /api/alert/:id/acknowledge
      const alertAckMatch = pathname.match(/^\/api\/alert\/(\d+)\/acknowledge$/);
      if (alertAckMatch && method === 'PUT') {
        const id = parseInt(alertAckMatch[1]);
        if (Number.isNaN(id)) {
          jsonRes(res, 400, { success: false, error: 'Invalid alert ID' });
          return;
        }
        db.acknowledgeAlert(id);
        jsonRes(res, 200, { success: true });
        console.log('[ALERT] Alert acknowledged:', id);
        return;
      }

      // ══════════════════════════════════════════════════════════
      // REPORTS & EXPORT
      // ══════════════════════════════════════════════════════════

      // GET /api/report/daily?deviceId=X&date=2026-06-17
      if (pathname === '/api/report/daily' && method === 'GET') {
        const deviceId = query.deviceId ? parseInt(query.deviceId) : null;
        const date = query.date || new Date().toISOString().slice(0, 10);
        if (!deviceId || Number.isNaN(deviceId)) {
          jsonRes(res, 400, { success: false, error: 'deviceId required' });
          return;
        }
        const report = db.getDailyReport(deviceId, date);
        jsonRes(res, 200, { success: true, data: report });
        return;
      }

      // GET /api/report/range?deviceId=X&from=2026-06-01&to=2026-06-17
      if (pathname === '/api/report/range' && method === 'GET') {
        const deviceId = query.deviceId ? parseInt(query.deviceId) : null;
        const from = query.from || new Date().toISOString().slice(0, 10);
        const to = query.to || new Date().toISOString().slice(0, 10);
        if (!deviceId || Number.isNaN(deviceId)) {
          jsonRes(res, 400, { success: false, error: 'deviceId required' });
          return;
        }
        const reports = db.getDailyReportRange(deviceId, from, to);
        jsonRes(res, 200, { success: true, data: reports });
        return;
      }

      // GET /api/export/csv/:deviceId?from=X&to=Y
      const csvExportMatch = pathname.match(/^\/api\/export\/csv\/(\d+)$/);
      if (csvExportMatch && method === 'GET') {
        const deviceId = parseInt(csvExportMatch[1]);
        if (Number.isNaN(deviceId)) {
          jsonRes(res, 400, { success: false, error: 'Invalid device ID' });
          return;
        }
        const from = query.from || new Date().toISOString().slice(0, 10);
        const to = query.to || new Date().toISOString().slice(0, 10);
        const csv = db.getPositionsCSV(deviceId, from, to);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="trackdrive_export_' + deviceId + '_' + from + '_' + to + '.csv"');
        res.writeHead(200);
        res.end(csv);
        return;
      }

      // ══════════════════════════════════════════════════════════
      // ADMIN
      // ══════════════════════════════════════════════════════════

      // GET /api/admin/users — list all users (admin only)
      if (pathname === '/api/admin/users' && method === 'GET') {
        const adminSession = requireAdmin(req, res);
        if (!adminSession) return;
        const users = db.getAllUsers();
        jsonRes(res, 200, { success: true, data: users });
        return;
      }

      // POST /api/admin/user — create user (admin only)
      if (pathname === '/api/admin/user' && method === 'POST') {
        const adminSession = requireAdmin(req, res);
        if (!adminSession) return;
        readBody(req, (err, body) => {
          if (err) {
            jsonRes(res, 400, { success: false, error: err.message });
            return;
          }
          try {
            const { username, password, role } = JSON.parse(body);
            if (!username || !password) {
              jsonRes(res, 400, { success: false, error: 'username and password required' });
              return;
            }

            if (!bcrypt) {
              jsonRes(res, 500, { success: false, error: 'bcryptjs not installed' });
              return;
            }
            const hash = bcrypt.hashSync(password, 10);
            const id = db.registerUser(username, hash, role || 'viewer');
            jsonRes(res, 200, { success: true, data: { id, username, role: role || 'viewer' } });
            console.log('[ADMIN] User created:', username, '(' + (role || 'viewer') + ')');
          } catch (e) {
            jsonRes(res, 400, { success: false, error: 'Invalid JSON' });
          }
        });
        return;
      }

      // DELETE /api/admin/user/:id — delete user (admin only)
      const adminUserMatch = pathname.match(/^\/api\/admin\/user\/(\d+)$/);
      if (adminUserMatch && method === 'DELETE') {
        const adminSession = requireAdmin(req, res);
        if (!adminSession) return;
        const id = parseInt(adminUserMatch[1]);
        if (Number.isNaN(id)) {
          jsonRes(res, 400, { success: false, error: 'Invalid user ID' });
          return;
        }
        db.deleteUser(id);
        jsonRes(res, 200, { success: true });
        console.log('[ADMIN] User deleted:', id);
        return;
      }

      // ══════════════════════════════════════════════════════════
      // EXISTING ENDPOINTS
      // ══════════════════════════════════════════════════════════

      // GET /api/status — server status
      if (pathname === '/api/status' && method === 'GET') {
        const clients = [];
        tcpClients.forEach((info, sock) => {
          clients.push({ imei: info.imei, deviceId: info.deviceId, address: sock.remoteAddress });
        });
        jsonRes(res, 200, {
          success: true,
          data: {
            uptime: process.uptime(),
            tcpPort: CONFIG.tcpPort,
            httpPort: CONFIG.httpPort,
            connectedDevices: clients,
            dbPath: CONFIG.dbPath,
            sessions: sessionStore.size,
            rateLimitEntries: rateLimitStore.size,
          },
        });
        return;
      }

      // GET /api/devices — list all devices
      if (pathname === '/api/devices' && method === 'GET') {
        const devices = db.getAllDevices();
        jsonRes(res, 200, { success: true, data: devices });
        return;
      }

      // GET /api/device/:id — device detail
      const deviceMatch = pathname.match(/^\/api\/device\/(\d+)$/);
      if (deviceMatch && method === 'GET') {
        const deviceId = parseInt(deviceMatch[1]);
        if (Number.isNaN(deviceId)) {
          jsonRes(res, 400, { success: false, error: 'Invalid device ID' });
          return;
        }
        const device = db.getDeviceById(deviceId);
        if (!device) { jsonRes(res, 404, { success: false, error: 'Device tidak ditemukan' }); return; }
        const stats = db.getDeviceStats(deviceId);
        jsonRes(res, 200, { success: true, data: { ...device, stats } });
        return;
      }

      // PUT /api/device/:id — update device info
      if (deviceMatch && method === 'PUT') {
        const deviceId = parseInt(deviceMatch[1]);
        if (Number.isNaN(deviceId)) {
          jsonRes(res, 400, { success: false, error: 'Invalid device ID' });
          return;
        }
        readBody(req, (err, body) => {
          if (err) {
            jsonRes(res, 400, { success: false, error: err.message });
            return;
          }
          try {
            const fields = JSON.parse(body);
            db.updateDevice(deviceId, fields);
            jsonRes(res, 200, { success: true });
          } catch (e) {
            jsonRes(res, 400, { success: false, error: 'Invalid JSON' });
          }
        });
        return;
      }

      // DELETE /api/device/:id — delete device
      if (deviceMatch && method === 'DELETE') {
        const deviceId = parseInt(deviceMatch[1]);
        if (Number.isNaN(deviceId)) {
          jsonRes(res, 400, { success: false, error: 'Invalid device ID' });
          return;
        }
        const device = db.getDeviceById(deviceId);
        if (!device) {
          jsonRes(res, 404, { success: false, error: 'Device tidak ditemukan' });
          return;
        }
        // Clean up in-memory device state
        delete deviceStates[deviceId];
        db.deleteDevice(deviceId);
        jsonRes(res, 200, { success: true });
        console.log('[ADMIN] Device deleted:', device.name || device.imei, '(ID:', deviceId + ')');
        return;
      }

      // GET /api/positions/:deviceId — get positions (with pagination)
      const posMatch = pathname.match(/^\/api\/positions\/(\d+)$/);
      if (posMatch && method === 'GET') {
        const deviceId = parseInt(posMatch[1]);
        if (Number.isNaN(deviceId)) {
          jsonRes(res, 400, { success: false, error: 'Invalid device ID' });
          return;
        }
        const from = query.from ? parseInt(query.from) : null;
        const to = query.to ? parseInt(query.to) : null;
        const page = query.page ? parseInt(query.page) : 1;
        const pageSize = query.pageSize ? parseInt(query.pageSize) : 1000;

        // Validate parsed values
        const safePage = Number.isNaN(page) || page < 1 ? 1 : page;
        const safePageSize = Number.isNaN(pageSize) || pageSize < 1 ? 1000 : Math.min(pageSize, 10000);
        const offset = (safePage - 1) * safePageSize;

        // Fetch enough records for pagination (offset + limit)
        const positions = db.getPositions(deviceId, from, to, safePageSize + offset);
        const paginated = positions.slice(offset, offset + safePageSize);
        jsonRes(res, 200, {
          success: true,
          data: paginated,
          count: paginated.length,
          page: safePage,
          pageSize: safePageSize,
        });
        return;
      }

      // GET /api/positions/:deviceId/today — today positions
      const todayMatch = pathname.match(/^\/api\/positions\/(\d+)\/today$/);
      if (todayMatch && method === 'GET') {
        const deviceId = parseInt(todayMatch[1]);
        if (Number.isNaN(deviceId)) {
          jsonRes(res, 400, { success: false, error: 'Invalid device ID' });
          return;
        }
        const positions = db.getTodayPositions(deviceId);
        jsonRes(res, 200, { success: true, data: positions, count: positions.length });
        return;
      }

      // GET /api/positions/:deviceId/latest — latest position
      const latestMatch = pathname.match(/^\/api\/positions\/(\d+)\/latest$/);
      if (latestMatch && method === 'GET') {
        const deviceId = parseInt(latestMatch[1]);
        if (Number.isNaN(deviceId)) {
          jsonRes(res, 400, { success: false, error: 'Invalid device ID' });
          return;
        }
        const pos = db.getLastPosition(deviceId);
        jsonRes(res, 200, { success: true, data: pos || null });
        return;
      }

      // GET /api/positions/:deviceId/all — all positions (max 50000)
      const allMatch = pathname.match(/^\/api\/positions\/(\d+)\/all$/);
      if (allMatch && method === 'GET') {
        const deviceId = parseInt(allMatch[1]);
        if (Number.isNaN(deviceId)) {
          jsonRes(res, 400, { success: false, error: 'Invalid device ID' });
          return;
        }
        const positions = db.getPositions(deviceId, null, null, 50000);
        jsonRes(res, 200, { success: true, data: positions, count: positions.length });
        return;
      }

      // GET /api/tracks/:deviceId — list tracks
      const tracksMatch = pathname.match(/^\/api\/tracks\/(\d+)$/);
      if (tracksMatch && method === 'GET') {
        const deviceId = parseInt(tracksMatch[1]);
        if (Number.isNaN(deviceId)) {
          jsonRes(res, 400, { success: false, error: 'Invalid device ID' });
          return;
        }
        const tracks = db.getTracks(deviceId);
        jsonRes(res, 200, { success: true, data: tracks });
        return;
      }

      // GET /api/track/:trackId — track detail with positions
      const trackDetailMatch = pathname.match(/^\/api\/track\/(\d+)$/);
      if (trackDetailMatch && method === 'GET') {
        const trackId = parseInt(trackDetailMatch[1]);
        if (Number.isNaN(trackId)) {
          jsonRes(res, 400, { success: false, error: 'Invalid track ID' });
          return;
        }
        const track = db.getTrackById(trackId);
        if (!track) { jsonRes(res, 404, { success: false, error: 'Track tidak ditemukan' }); return; }
        // Get positions within track time range
        const fromTime = new Date(track.start_time).getTime();
        const toTime = track.end_time ? new Date(track.end_time).getTime() : Date.now();
        const positions = db.getPositions(track.device_id, fromTime, toTime);
        jsonRes(res, 200, { success: true, data: { ...track, positions } });
        return;
      }

      // DELETE /api/track/:trackId
      if (trackDetailMatch && method === 'DELETE') {
        const trackId = parseInt(trackDetailMatch[1]);
        if (Number.isNaN(trackId)) {
          jsonRes(res, 400, { success: false, error: 'Invalid track ID' });
          return;
        }
        db.deleteTrack(trackId);
        jsonRes(res, 200, { success: true });
        return;
      }

      // GET /api/stats/:deviceId — device stats
      const statsMatch = pathname.match(/^\/api\/stats\/(\d+)$/);
      if (statsMatch && method === 'GET') {
        const deviceId = parseInt(statsMatch[1]);
        if (Number.isNaN(deviceId)) {
          jsonRes(res, 400, { success: false, error: 'Invalid device ID' });
          return;
        }
        const stats = db.getDeviceStats(deviceId);
        jsonRes(res, 200, { success: true, data: stats });
        return;
      }

      // GET /api/export/:deviceId — export device data (JSON)
      const exportMatch = pathname.match(/^\/api\/export\/(\d+)$/);
      if (exportMatch && method === 'GET') {
        const deviceId = parseInt(exportMatch[1]);
        if (Number.isNaN(deviceId)) {
          jsonRes(res, 400, { success: false, error: 'Invalid device ID' });
          return;
        }
        const data = db.exportDeviceData(deviceId);
        res.setHeader('Content-Disposition', 'attachment; filename="trackdrive_export.json"');
        jsonRes(res, 200, data);
        return;
      }

      // ── 404 ──
      jsonRes(res, 404, { success: false, error: 'Endpoint tidak ditemukan' });

    } catch (err) {
      console.error('[HTTP] Error:', err.message || err);
      jsonRes(res, 500, { success: false, error: 'Internal server error' });
    }
    return;
  }

  // Static file not found
  jsonRes(res, 404, { success: false, error: 'Not found' });
});

httpServer.listen(CONFIG.httpPort, CONFIG.httpHost, () => {
  console.log('[HTTP] REST API listening on', CONFIG.httpHost + ':' + CONFIG.httpPort);
  console.log('[HTTP] Frontend: http://localhost:' + CONFIG.httpPort);
  console.log('');
  console.log('─── API Endpoints ───────────────────────────────────');
  console.log('GET  /api/status                     - Status server');
  console.log('GET  /api/devices                    - Daftar semua device');
  console.log('GET  /api/device/:id                 - Detail device');
  console.log('PUT  /api/device/:id                 - Update device info');
  console.log('GET  /api/positions/:id              - Posisi (query: from, to, page, pageSize)');
  console.log('GET  /api/positions/:id/today        - Posisi hari ini');
  console.log('GET  /api/positions/:id/latest       - Posisi terakhir');
  console.log('GET  /api/positions/:id/all          - Semua posisi (max 50000)');
  console.log('GET  /api/tracks/:id                 - Daftar track');
  console.log('GET  /api/track/:trackId             - Detail track + posisi');
  console.log('DELETE /api/track/:trackId           - Hapus track');
  console.log('GET  /api/stats/:id                  - Statistik device');
  console.log('GET  /api/export/:id                 - Export data JSON');
  console.log('──────────────────────────────────────────────────────');
  console.log('─── Auth ─────────────────────────────────────────────');
  console.log('POST /api/auth/login                 - Login');
  console.log('POST /api/auth/logout                - Logout');
  console.log('GET  /api/auth/me                    - Current user');
  console.log('──────────────────────────────────────────────────────');
  console.log('─── Server Tracks ────────────────────────────────────');
  console.log('GET  /api/server-tracks              - All server tracks');
  console.log('GET  /api/server-tracks/:deviceId    - Tracks for device');
  console.log('GET  /api/server-track/:trackId      - Track detail');
  console.log('POST /api/server-track               - Save track');
  console.log('DELETE /api/server-track/:trackId    - Delete track');
  console.log('──────────────────────────────────────────────────────');
  console.log('─── Geofences ────────────────────────────────────────');
  console.log('GET  /api/geofences?deviceId=X       - List geofences');
  console.log('POST /api/geofence                   - Create geofence');
  console.log('PUT  /api/geofence/:id               - Update geofence');
  console.log('DELETE /api/geofence/:id             - Delete geofence');
  console.log('──────────────────────────────────────────────────────');
  console.log('─── Alerts ───────────────────────────────────────────');
  console.log('GET  /api/alerts                     - List alerts');
  console.log('PUT  /api/alert/:id/acknowledge      - Acknowledge alert');
  console.log('GET  /api/alerts/count               - Unacknowledged count');
  console.log('──────────────────────────────────────────────────────');
  console.log('─── Reports ──────────────────────────────────────────');
  console.log('GET  /api/report/daily               - Daily report');
  console.log('GET  /api/report/range               - Range report');
  console.log('GET  /api/export/csv/:deviceId       - CSV export');
  console.log('──────────────────────────────────────────────────────');
  console.log('─── Admin ────────────────────────────────────────────');
  console.log('GET  /api/admin/users                - List users (admin)');
  console.log('POST /api/admin/user                 - Create user (admin)');
  console.log('DELETE /api/admin/user/:id           - Delete user (admin)');
  console.log('──────────────────────────────────────────────────────');
  console.log('');
  console.log('─── Konfigurasi FMB130 ──────────────────────────────');
  console.log('Server IP   : <IP komputer Anda>');
  console.log('TCP Port    : ' + CONFIG.tcpPort);
  console.log('Protocol    : TCP');
  console.log('Data Codec  : Codec 8');
  console.log('──────────────────────────────────────────────────────');
  console.log('');
});

httpServer.on('error', (err) => {
  console.error('[HTTP] Server error:', err.message);
});

// ══════════════════════════════════════════════════════════════════
// AUTO DATA CLEANUP (every 6 hours)
// ══════════════════════════════════════════════════════════════════

function runCleanup() {
  try {
    // Delete positions older than 90 days
    const deletedPositions = db.deleteOldPositionsByDays(90);
    if (deletedPositions > 0) {
      console.log('[CLEANUP] Deleted', deletedPositions, 'positions older than 90 days');
    }

    // Delete acknowledged alerts older than 30 days
    const deletedAlerts = db.deleteOldAlerts(30);
    if (deletedAlerts > 0) {
      console.log('[CLEANUP] Deleted', deletedAlerts, 'acknowledged alerts older than 30 days');
    }

    // Check offline devices
    const offlineAlerts = db.checkOfflineDevices(CONFIG.offlineTimeoutMinutes);
    if (offlineAlerts.length > 0) {
      console.log('[CLEANUP] Created', offlineAlerts.length, 'offline device alerts');
    }

    if (deletedPositions > 0 || deletedAlerts > 0 || offlineAlerts.length > 0) {
      console.log('[CLEANUP] Cleanup completed at', new Date().toISOString());
    }
  } catch (err) {
    console.error('[CLEANUP] Error during cleanup:', err.message);
  }
}

// Run cleanup immediately once, then every 6 hours
runCleanup();
const cleanupInterval = setInterval(runCleanup, CONFIG.cleanupIntervalMs);

// Separate offline check every 15 minutes
const offlineCheckInterval = setInterval(() => {
  try {
    const offlineAlerts = db.checkOfflineDevices(CONFIG.offlineTimeoutMinutes);
    if (offlineAlerts.length > 0) {
      console.log('[OFFLINE] Created', offlineAlerts.length, 'offline device alerts');
    }
  } catch (err) {
    console.error('[OFFLINE] Error checking offline devices:', err.message);
  }
}, CONFIG.offlineCheckIntervalMs);

// ══════════════════════════════════════════════════════════════════
// GRACEFUL SHUTDOWN
// ══════════════════════════════════════════════════════════════════

let isShuttingDown = false;

function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log('\n[SERVER] Received', signal, '— shutting down gracefully...');

  // Clear intervals
  clearInterval(cleanupInterval);
  clearInterval(offlineCheckInterval);
  clearInterval(sessionCleanupInterval);
  clearInterval(rateLimitCleanupInterval);

  // Close all TCP client connections
  for (const [socket] of tcpClients) {
    socket.destroy();
  }
  tcpClients.clear();

  // Close TCP server
  tcpServer.close(() => {
    console.log('[TCP] Server closed');
  });

  // Close HTTP server
  httpServer.close(() => {
    console.log('[HTTP] Server closed');
  });

  // Close database
  try {
    db.close();
    console.log('[DB] Database closed');
  } catch (err) {
    console.error('[DB] Error closing database:', err.message);
  }

  console.log('[SERVER] Goodbye!');
  setTimeout(() => process.exit(0), 1000);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

process.on('uncaughtException', (err) => {
  console.error('[SERVER] Uncaught exception:', err.message || err);
  console.error(err.stack);
  // Don't crash — log and continue
});

process.on('unhandledRejection', (reason) => {
  console.error('[SERVER] Unhandled rejection:', reason);
  // Don't crash — log and continue
});
