import { deflateSync } from "node:zlib";

const table = new Int32Array(256);

for (let n = 0; n < 256; n += 1) {
  let c = n;

  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  table[n] = c;
}

function crc(bytes: Buffer) {
  let c = -1;

  for (const byte of bytes) c = table[(c ^ byte) & 0xff] ^ (c >>> 8);

  return (c ^ -1) >>> 0;
}

function chunk(type: string, data: Buffer) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc(body));

  return Buffer.concat([length, body, checksum]);
}

/** A simple RGB gradient PNG, for image preview and fit tests. */
export function png(width = 640, height = 360) {
  const pixels = Buffer.alloc((width * 3 + 1) * height);
  let offset = 0;

  for (let y = 0; y < height; y += 1) {
    pixels[offset] = 0;
    offset += 1;

    for (let x = 0; x < width; x += 1) {
      pixels[offset] = Math.round(40 + (x / width) * 170);
      pixels[offset + 1] = Math.round(70 + (y / height) * 120);
      pixels[offset + 2] = Math.round(170 - (x / width) * 90);
      offset += 3;
    }
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
