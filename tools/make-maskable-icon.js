/**
 * Draws app/icon-maskable-512.png — the ShiftMate clock on a full-bleed teal square.
 *
 *   node tools/make-maskable-icon.js
 *
 * A *maskable* icon is cropped by Android to whatever shape the launcher uses (circle,
 * squircle, rounded square), so only the middle 80% — a circle of radius 205 on a 512
 * canvas — is guaranteed to survive. The poc icons draw the clock at radius 170 with a
 * 22 px stroke, which just fits that circle; this one pulls it in to radius 140 so there
 * is real margin, and fills the whole square with the brand teal so no mask can ever
 * show a corner of something else.
 *
 * No dependencies: a PNG is a zlib stream of filter-0 scanlines plus three chunks.
 * Placeholder artwork, like the poc icons — M6 replaces both with the shop's own.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 512;
const TEAL = [0x0f, 0x76, 0x6e];        // --teal in app/css/app.css
const WHITE = [0xff, 0xff, 0xff];

const RING_RADIUS = 140;                 // well inside the 205 px maskable safe circle
const RING_STROKE = 26;
const MINUTE_HAND = { angle: -90, length: 96 };   // straight up: 12
const HOUR_HAND = { angle: 35, length: 74 };      // down-right: about 4 o'clock
const HAND_STROKE = 24;

const mid = (SIZE - 1) / 2;

/** How far (x, y) is from the line segment a→b. */
function distanceToSegment(x, y, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
}

/** 1 inside, 0 outside, with a one-pixel feather so the curves are not jagged. */
const coverage = (distance, halfWidth) =>
  Math.max(0, Math.min(1, halfWidth + 0.5 - distance));

function hand(spec) {
  const radians = (spec.angle * Math.PI) / 180;
  return { x: mid + Math.cos(radians) * spec.length, y: mid + Math.sin(radians) * spec.length };
}

function draw() {
  const minute = hand(MINUTE_HAND);
  const hour = hand(HOUR_HAND);
  const raw = Buffer.alloc(SIZE * (SIZE * 3 + 1));
  let at = 0;

  for (let y = 0; y < SIZE; y++) {
    raw[at++] = 0;                                        // filter type 0: none
    for (let x = 0; x < SIZE; x++) {
      const ring = coverage(Math.abs(Math.hypot(x - mid, y - mid) - RING_RADIUS), RING_STROKE / 2);
      const m = coverage(distanceToSegment(x, y, mid, mid, minute.x, minute.y), HAND_STROKE / 2);
      const h = coverage(distanceToSegment(x, y, mid, mid, hour.x, hour.y), HAND_STROKE / 2);
      const ink = Math.max(ring, m, h);
      for (let c = 0; c < 3; c++) {
        raw[at++] = Math.round(TEAL[c] + (WHITE[c] - TEAL[c]) * ink);
      }
    }
  }
  return raw;
}

function chunk(type, body) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed) >>> 0);
  return Buffer.concat([length, typed, crc]);
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return c ^ -1;
}

const header = Buffer.alloc(13);
header.writeUInt32BE(SIZE, 0);
header.writeUInt32BE(SIZE, 4);
header[8] = 8;        // 8 bits per channel
header[9] = 2;        // truecolour, no alpha: a maskable icon is full-bleed by definition
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', header),
  chunk('IDAT', zlib.deflateSync(draw(), { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);

const out = path.join(__dirname, '..', 'app', 'icon-maskable-512.png');
fs.writeFileSync(out, png);
console.log(`wrote ${out} (${png.length} bytes)`);
