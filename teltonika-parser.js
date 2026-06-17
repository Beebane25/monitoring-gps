/**
 * Teltonika Codec 8 Protocol Parser
 * Mendecode data GPS dari perangkat FMB130 / FMB series
 *
 * Referensi: Teltonika Data Sending Protocol (Codec 8)
 * https://wiki.teltonika-gps.com/view/Codec
 *
 * CRC32: CRC-32/MPEG-2 (polynomial 0x04C11DB7, non-reflected)
 */

'use strict';

// ── CRC-32/MPEG-2 LOOKUP TABLE ─────────────────────────────────
// Polynomial: 0x04C11DB7, init: 0xFFFFFFFF, no reflection, no final XOR
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let crc = i << 24;
  for (let j = 0; j < 8; j++) {
    if (crc & 0x80000000) {
      crc = ((crc << 1) ^ 0x04C11DB7) >>> 0;
    } else {
      crc = (crc << 1) >>> 0;
    }
  }
  CRC_TABLE[i] = crc;
}

/**
 * Hitung CRC-32/MPEG-2 untuk buffer
 * @param {Buffer} buf - Data input
 * @param {number} [start=0] - Offset awal
 * @param {number} [length] - Panjang data (default: sampai akhir buffer)
 * @returns {number} CRC32 value (unsigned 32-bit)
 */
function crc32(buf, start, length) {
  start = start || 0;
  length = length !== undefined ? length : buf.length - start;
  let crc = 0xFFFFFFFF;
  for (let i = start; i < start + length; i++) {
    const byte = buf[i];
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xFF]) >>> 0;
  }
  return crc >>> 0;
}

// ── PARSER UTAMA ──────────────────────────────────────────────
class TeltonikaParser {

  /**
   * Parse IMEI dari handshake packet
   * Format: [2 bytes length][IMEI ASCII string]
   * @param {Buffer} buf
   * @returns {string|null} IMEI atau null jika invalid
   */
  static parseIMEI(buf) {
    if (buf.length < 2) return null;
    const len = buf.readUInt16BE(0);
    if (len < 15 || len > 17 || buf.length < 2 + len) return null;
    const imei = buf.slice(2, 2 + len).toString('ascii');
    // IMEI harus 15 digit
    if (!/^\d{15}$/.test(imei)) return null;
    return imei;
  }

  /**
   * Buat response untuk IMEI handshake
   * @param {boolean} accepted
   * @returns {Buffer}
   */
  static imeiResponse(accepted) {
    const buf = Buffer.alloc(1);
    buf.writeUInt8(accepted ? 0x01 : 0x00, 0);
    return buf;
  }

  /**
   * Parse data packet dari FMB130 (Codec 8)
   * @param {Buffer} buf - Buffer data lengkap
   * @returns {Object|null} Parsed data atau null
   */
  static parseData(buf) {
    // Minimal header: 4(preamble) + 4(dataLen) + 1(codec) + 1(count) = 10
    // + 4(crc) at end = 14 minimum
    if (buf.length < 14) return null;

    let offset = 0;

    // 4 bytes: Preamble (0x00000000)
    const preamble = buf.readUInt32BE(offset); offset += 4;
    if (preamble !== 0x00000000) return null;

    // 4 bytes: Data field length (termasuk codec, count, records, CRC)
    const dataLen = buf.readUInt32BE(offset); offset += 4;

    // Pastikan buffer cukup panjang
    const expectedLen = 4 + 4 + dataLen + 4; // preamble + dataLen + data + crc
    if (buf.length < expectedLen) return null;

    // Data field starts at current offset (after preamble + dataLen)
    const dataFieldStart = offset;

    // 1 byte: Codec ID (harus 0x08 untuk Codec 8)
    const codecId = buf.readUInt8(offset); offset += 1;
    if (codecId !== 0x08) return null;

    // 1 byte: Number of records (AVL record count)
    const recordCount = buf.readUInt8(offset); offset += 1;

    const records = [];

    for (let i = 0; i < recordCount; i++) {
      const record = this._parseAVLRecord(buf, offset);
      if (!record) return null;
      records.push(record.data);
      offset = record.offset;
    }

    // 1 byte: Number of records (harus sama dengan di atas)
    const recordCount2 = buf.readUInt8(offset); offset += 1;
    if (recordCount2 !== recordCount) return null;

    // ── CRC32 Verification ──
    // CRC is computed over the entire data field (codec ID through 2nd record count),
    // which is dataLen - 4 bytes (excluding the 4-byte CRC at the end of data field)
    const crcOffset = dataFieldStart + dataLen - 4;
    const receivedCRC = buf.readUInt32BE(crcOffset);
    const crcDataLength = dataLen - 4; // bytes to compute CRC over
    const calculatedCRC = crc32(buf, dataFieldStart, crcDataLength);

    if (receivedCRC !== calculatedCRC) {
      console.warn(
        '[TELTONIKA] CRC32 MISMATCH — received: 0x' + receivedCRC.toString(16).toUpperCase().padStart(8, '0') +
        ', calculated: 0x' + calculatedCRC.toString(16).toUpperCase().padStart(8, '0') +
        ' (data length: ' + dataLen + ', records: ' + recordCount + ')'
      );
      // Data masih diproses untuk backwards compatibility
    }

    return {
      codecId: codecId,
      recordCount: recordCount,
      records: records,
      crc: {
        received: receivedCRC,
        calculated: calculatedCRC,
        valid: receivedCRC === calculatedCRC
      }
    };
  }

  /**
   * Parse satu AVL record (Codec 8)
   */
  static _parseAVLRecord(buf, offset) {
    const start = offset;

    // 8 bytes: Timestamp (miliseconds since 2000-01-01 00:00:00 UTC)
    const timestamp = this._readUInt64BE(buf, offset); offset += 8;

    // 1 byte: Priority (0=Low, 1=High, 2=Panic)
    const priority = buf.readUInt8(offset); offset += 1;

    // ── GPS Element (15 bytes) ──
    // 4 bytes: Longitude (dalam 1/10000000 derajat, signed)
    const longitude = buf.readInt32BE(offset) / 10000000; offset += 4;

    // 4 bytes: Latitude (dalam 1/10000000 derajat, signed)
    const latitude = buf.readInt32BE(offset) / 10000000; offset += 4;

    // 2 bytes: Altitude (meter, signed)
    const altitude = buf.readInt16BE(offset); offset += 2;

    // 2 bytes: Angle (derajat, 0-359)
    const angle = buf.readUInt16BE(offset); offset += 2;

    // 1 byte: Satellites (jumlah satelit)
    const satellites = buf.readUInt8(offset); offset += 1;

    // 2 bytes: Speed (km/h)
    const speed = buf.readUInt16BE(offset); offset += 2;

    // ── IO Element ──
    // 1 byte: Event IO ID
    const eventIOId = buf.readUInt8(offset); offset += 1;

    // 1 byte: Total IO elements count
    const totalIOCount = buf.readUInt8(offset); offset += 1;

    // Parse IO elements berdasarkan panjang byte
    const io = {};

    // 1-byte IO elements
    const n1 = buf.readUInt8(offset); offset += 1;
    for (let i = 0; i < n1; i++) {
      const id = buf.readUInt8(offset); offset += 1;
      const val = buf.readInt8(offset); offset += 1;
      io['io' + id] = val;
    }

    // 2-byte IO elements
    const n2 = buf.readUInt8(offset); offset += 1;
    for (let i = 0; i < n2; i++) {
      const id = buf.readUInt8(offset); offset += 1;
      const val = buf.readInt16BE(offset); offset += 2;
      io['io' + id] = val;
    }

    // 4-byte IO elements
    const n4 = buf.readUInt8(offset); offset += 1;
    for (let i = 0; i < n4; i++) {
      const id = buf.readUInt8(offset); offset += 1;
      const val = buf.readInt32BE(offset); offset += 4;
      io['io' + id] = val;
    }

    // 8-byte IO elements (Codec 8 Extended)
    if (buf.length >= offset + 1) {
      const n8 = buf.readUInt8(offset); offset += 1;
      for (let i = 0; i < n8; i++) {
        // Bounds check: need 1 byte ID + 8 bytes value per element
        if (buf.length < offset + 1 + 8) break;
        const id = buf.readUInt8(offset); offset += 1;
        const val = this._readInt64BE(buf, offset); offset += 8;
        io['io' + id] = val;
      }
    }

    // Konversi timestamp: FMB130 pakai epoch sejak 2000-01-01
    const epoch2000 = 946684800000; // ms dari 1970-01-01 ke 2000-01-01
    const timestampMs = Number(timestamp) + epoch2000;

    return {
      offset: offset,
      data: {
        timestamp: new Date(timestampMs).toISOString(),
        timestampMs: timestampMs,
        priority: priority,
        latitude: latitude,
        longitude: longitude,
        altitude: altitude,
        angle: angle,
        satellites: satellites,
        speed: speed,
        eventIOId: eventIOId,
        io: io,
        // Decode IO umum FMB130
        ignition: io.io1 || 0,         // Ignition status
        movement: io.io248 || io.io1 || 0, // Movement
        gsmSignal: io.io21 || 0,       // GSM signal level
        batteryVoltage: io.io67 || 0,  // Battery voltage (mV)
        externalVoltage: io.io66 || 0, // External voltage (mV)
        totalOdometer: io.io199 || 0,  // Total odometer (m)
        tripOdometer: io.io16 || 0,    // Trip odometer (m)
        digitalOutput1: io.io176 || 0, // Digital output 1
        digitalInput1: io.io1 || 0,    // Digital input 1 (Ignition)
        pdop: io.io181 || 0,           // Position DOP
        hdop: io.io182 || 0,           // Horizontal DOP
        // Fuel level (jika ada sensor)
        fuelLevel: io.io83 || 0,
        // Temperature (jika ada sensor)
        temperature: io.io72 || 0,
      }
    };
  }

  /**
   * Baca 64-bit unsigned integer dari buffer
   */
  static _readUInt64BE(buf, offset) {
    const hi = buf.readUInt32BE(offset);
    const lo = buf.readUInt32BE(offset + 4);
    return BigInt(hi) * BigInt(0x100000000) + BigInt(lo);
  }

  /**
   * Baca 64-bit signed integer dari buffer
   */
  static _readInt64BE(buf, offset) {
    let val = this._readUInt64BE(buf, offset);
    if (val >= BigInt('0x8000000000000000')) {
      val -= BigInt('0x10000000000000000');
    }
    return Number(val);
  }

  /**
   * Hitung CRC32 dari buffer
   * @param {Buffer} buf - Data input
   * @param {number} [start=0] - Offset awal
   * @param {number} [length] - Panjang data
   * @returns {number} CRC32 value
   */
  static calculateCRC32(buf, start, length) {
    return crc32(buf, start, length);
  }

  /**
   * Parse data dengan logging untuk debugging
   */
  static parseDataDebug(buf) {
    console.log('[DEBUG] Raw buffer (' + buf.length + ' bytes):');
    console.log(buf.toString('hex').match(/.{1,2}/g).join(' '));
    return this.parseData(buf);
  }
}

module.exports = TeltonikaParser;
