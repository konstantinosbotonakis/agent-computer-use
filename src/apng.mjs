// Puts PNG images of the same size together as one animated PNG (APNG), which browsers and image
// viewers play like a GIF. Each image's compressed pixel data is used as it is, so no image has to
// be decoded, and nothing outside Node is needed.

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([length, typeAndData, crc]);
}

function chunksOf(png) {
  const chunks = [];
  for (let offset = SIGNATURE.length; offset < png.length; ) {
    const length = png.readUInt32BE(offset);
    chunks.push({ type: png.toString("ascii", offset + 4, offset + 8), data: png.subarray(offset + 8, offset + 8 + length) });
    offset += 12 + length;
  }
  return chunks;
}

function u32(...values) {
  const bytes = Buffer.alloc(4 * values.length);
  values.forEach((value, index) => bytes.writeUInt32BE(value, 4 * index));
  return bytes;
}

// The image header: size, bit depth and colour type. Frames must all have the first frame's.
export function pngHeader(png) {
  return png.subarray(16, 29);
}

// frames: [{ png, delayMs }], each a PNG with the same header as the first.
export function animatedPng(frames) {
  const [first, ...rest] = frames.map(({ png, delayMs }) => ({ chunks: chunksOf(png), delayMs }));
  const header = first.chunks.find(({ type }) => type === "IHDR").data;
  // Colour information and the like comes before the first image data, and is the same for every frame.
  const shared = first.chunks.slice(1, first.chunks.findIndex(({ type }) => type === "IDAT")).filter(({ type }) => type !== "acTL");
  let sequence = 0;
  const frameControl = (delayMs) => {
    const control = Buffer.alloc(26);
    control.writeUInt32BE(sequence++, 0);
    header.copy(control, 4, 0, 8); // width and height
    control.writeUInt16BE(Math.min(65_535, Math.round(delayMs)), 20);
    control.writeUInt16BE(1000, 22); // the delay is in milliseconds
    return chunk("fcTL", control);
  };
  const out = [SIGNATURE, chunk("IHDR", header), chunk("acTL", u32(frames.length, 0)), ...shared.map(({ type, data }) => chunk(type, data))];
  out.push(frameControl(first.delayMs), ...first.chunks.filter(({ type }) => type === "IDAT").map(({ data }) => chunk("IDAT", data)));
  for (const frame of rest) {
    out.push(frameControl(frame.delayMs));
    for (const { type, data } of frame.chunks) if (type === "IDAT") out.push(chunk("fdAT", Buffer.concat([u32(sequence++), data])));
  }
  out.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(out);
}
