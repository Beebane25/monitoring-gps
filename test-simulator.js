/**
 * FMB130 Simulator — Kirim data palsu ke TCP server
 * Berguna untuk testing tanpa perangkat fisik
 *
 * Jalankan: node test-simulator.js
 * Pastikan server.js sudah berjalan dulu!
 */

'use strict';

const net = require('net');

// ── KONFIGURASI ───────────────────────────────────────────────
const SERVER_HOST = process.env.TCP_HOST || '127.0.0.1';
const SERVER_PORT = parseInt(process.env.TCP_PORT) || 5027;
const IMEI = '860000051432619'; // IMEI palsu untuk testing
const SEND_INTERVAL = 3000; // Kirim data setiap 3 detik

// ── POSISI AWAL (Batam, Indonesia) ────────────────────────────
let lat = -1.0789;
let lng = 104.0169;
let heading = 45;
let speed = 35;
let odometer = 0;
let ignition = 1;

console.log('');
console.log('╔══════════════════════════════════════════════════╗');
console.log('║        FMB130 SIMULATOR v1.0                     ║');
console.log('╚══════════════════════════════════════════════════╝');
console.log('');
console.log('[SIM] Menghubungkan ke', SERVER_HOST + ':' + SERVER_PORT, '...');

const client = net.createConnection({ host: SERVER_HOST, port: SERVER_PORT }, () => {
  console.log('[SIM] ✓ Terhubung ke server!');

  // Kirim IMEI handshake
  const imeiBuf = buildIMEI(IMEI);
  client.write(imeiBuf);
  console.log('[SIM] IMEI dikirim:', IMEI);
});

client.on('data', (data) => {
  // Response dari server (ACK/NACK)
  if (data.length === 1) {
    if (data[0] === 0x01) {
      console.log('[SIM] ✓ Server menerima IMEI (ACK)');
      console.log('[SIM] Mulai mengirim data GPS setiap', SEND_INTERVAL/1000, 'detik...');
      console.log('');

      // Mulai kirim data periodik
      setInterval(() => {
        sendGPSData();
      }, SEND_INTERVAL);

      // Kirim data pertama
      sendGPSData();
    } else {
      console.log('[SIM] ✗ Server menolak IMEI (NACK)');
      client.destroy();
    }
  } else if (data.length === 4) {
    const count = data.readUInt32BE(0);
    if (count > 0) {
      console.log('[SIM] ✓ Server ACK:', count, 'record diterima');
    } else {
      console.log('[SIM] ⚠ Server NACK');
    }
  }
});

client.on('close', () => {
  console.log('[SIM] Koneksi ditutup');
  process.exit(0);
});

client.on('error', (err) => {
  console.error('[SIM] Error:', err.message);
  process.exit(1);
});

// ── BUILD IMEI PACKET ─────────────────────────────────────────
function buildIMEI(imei) {
  const buf = Buffer.alloc(2 + imei.length);
  buf.writeUInt16BE(imei.length, 0);
  buf.write(imei, 2, 'ascii');
  return buf;
}

// ── BUILD DATA PACKET (Codec 8) ───────────────────────────────
function sendGPSData() {
  // Update posisi (simulasi pergerakan)
  heading = (heading + (Math.random() - 0.5) * 30 + 360) % 360;
  speed = Math.max(0, Math.min(120, speed + (Math.random() - 0.45) * 15));

  const rad = heading * Math.PI / 180;
  const step = (speed / 3600) * 3 / 111000 * 180 / Math.PI;
  lat += Math.cos(rad) * step;
  lng += Math.sin(rad) * step;
  odometer += Math.round(speed * 3 / 3600 * 1000); // meter

  // Batas area (Batam)
  if (lat < -1.15 || lat > -1.01) heading = (360 - heading) % 360;
  if (lng < 103.95 || lng > 104.10) heading = (180 - heading + 360) % 360;

  // Sesekali simulasi ignition off/on
  if (Math.random() < 0.02) ignition = ignition ? 0 : 1;
  if (!ignition) speed = 0;

  const now = Date.now();
  // Timestamp FMB130: ms sejak 2000-01-01 00:00:00
  const epoch2000 = 946684800000;
  const fmbTimestamp = BigInt(now - epoch2000);

  const packet = buildDataPacket(fmbTimestamp, lat, lng, Math.round(speed), odometer, ignition);
  client.write(packet);

  console.log(
    '[GPS]',
    lat.toFixed(6), lng.toFixed(6),
    '|', Math.round(speed) + 'km/h',
    '| Heading:', Math.round(heading) + '°',
    '| Ign:', ignition ? 'ON' : 'OFF',
    '| Odo:', odometer + 'm'
  );
}

function buildDataPacket(timestamp, lat, lng, speed, odometer, ignition) {
  // Satu AVL record
  const recordSize = 8 + 1 + 4 + 4 + 2 + 2 + 1 + 2 + 1 + 1 + (1+1+1) + 1 + 0 + 1 + 0 + 1 + 0 + 1 + 0;

  // Total data field: 1(codec) + 1(count) + recordSize + 1(count2) = ...
  // Kita hitung lebih tepat:

  // Build record buffer
  const recBuf = Buffer.alloc(200); // lebih besar dari cukup
  let o = 0;

  // Timestamp (8 bytes)
  const tsHi = Number(timestamp / BigInt(0x100000000));
  const tsLo = Number(timestamp % BigInt(0x100000000));
  // Handle negative BigInt modulo
  const tsLoU = tsLo < 0 ? tsLo + 0x100000000 : tsLo;
  recBuf.writeUInt32BE(tsHi, o); o += 4;
  recBuf.writeUInt32BE(tsLoU, o); o += 4;

  // Priority (1 byte)
  recBuf.writeUInt8(0, o); o += 1;

  // GPS Element
  recBuf.writeInt32BE(Math.round(lng * 10000000), o); o += 4;
  recBuf.writeInt32BE(Math.round(lat * 10000000), o); o += 4;
  recBuf.writeInt16BE(10, o); o += 2;        // Altitude
  recBuf.writeUInt16BE(Math.round(heading), o); o += 2; // Angle
  recBuf.writeUInt8(8, o); o += 1;           // Satellites
  recBuf.writeUInt16BE(speed, o); o += 2;    // Speed

  // IO Elements
  recBuf.writeUInt8(0, o); o += 1;           // Event IO ID
  recBuf.writeUInt8(3, o); o += 1;           // Total IO count

  // 1-byte IO (2 elements: ignition, movement)
  recBuf.writeUInt8(2, o); o += 1;           // Count
  recBuf.writeUInt8(1, o); o += 1;           // ID: Digital Input 1 (Ignition)
  recBuf.writeInt8(ignition, o); o += 1;
  recBuf.writeUInt8(248, o); o += 1;         // ID: Movement
  recBuf.writeInt8(speed > 0 ? 1 : 0, o); o += 1;

  // 2-byte IO (0 elements)
  recBuf.writeUInt8(0, o); o += 1;

  // 4-byte IO (3 elements: GSM, battery, odometer)
  recBuf.writeUInt8(3, o); o += 1;           // Count
  recBuf.writeUInt8(21, o); o += 1;          // ID: GSM Signal
  recBuf.writeInt32BE(Math.floor(Math.random() * 5), o); o += 4;
  recBuf.writeUInt8(67, o); o += 1;          // ID: Battery Voltage
  recBuf.writeInt32BE(4100 + Math.floor(Math.random() * 200), o); o += 4;
  recBuf.writeUInt8(199, o); o += 1;         // ID: Total Odometer
  recBuf.writeInt32BE(odometer, o); o += 4;

  // 8-byte IO (0 elements)
  recBuf.writeUInt8(0, o); o += 1;

  const recordBuf = recBuf.slice(0, o);

  // Build full packet
  const dataFieldLen = 1 + 1 + recordBuf.length + 1; // codec + count + records + count2
  const totalLen = 4 + 4 + dataFieldLen + 4;          // preamble + dataLen + data + crc

  const packet = Buffer.alloc(totalLen);
  let p = 0;

  // Preamble
  packet.writeUInt32BE(0x00000000, p); p += 4;

  // Data field length
  packet.writeUInt32BE(dataFieldLen, p); p += 4;

  // Codec ID
  packet.writeUInt8(0x08, p); p += 1;

  // Record count
  packet.writeUInt8(1, p); p += 1;

  // Record data
  recordBuf.copy(packet, p); p += recordBuf.length;

  // Record count 2
  packet.writeUInt8(1, p); p += 1;

  // CRC (kita tulis 0 untuk simplicity, server tidak verifikasi CRC)
  packet.writeUInt32BE(0, p); p += 4;

  return packet;
}
