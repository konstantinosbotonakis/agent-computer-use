// Chrome native messaging frames every JSON message with a 32-bit length prefix in native
// byte order, which is little-endian on every platform Chrome supports.

export function encodeMessage(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

// Returns a function that takes raw stdin chunks and calls onMessage once per complete message.
// Chunks wait in a list until a whole message has arrived, and are joined once. A message that
// comes in many small chunks is not copied again for every chunk.
export function createMessageReader(onMessage) {
  let chunks = [];
  let size = 0;
  let length = -1; // the length of the message being read, once its 4 byte header has arrived
  return (chunk) => {
    chunks.push(chunk);
    size += chunk.length;
    for (;;) {
      if (length < 0) {
        if (size < 4) return;
        length = (chunks[0].length >= 4 ? chunks[0] : Buffer.concat(chunks, size)).readUInt32LE(0);
      }
      if (size < 4 + length) return;
      const buffered = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
      const body = buffered.subarray(4, 4 + length);
      const rest = buffered.subarray(4 + length);
      chunks = rest.length ? [rest] : [];
      size = rest.length;
      length = -1;
      onMessage(JSON.parse(body.toString("utf8")));
    }
  };
}

// Returns a function that takes decoded socket text and calls onLine once per complete line, without
// its newline. A line that is still unfinished is kept in pieces and joined once, and only the new
// text is searched for the next newline, so a long line that arrives in many chunks is not copied
// and searched again for each one. With maxLength, a line that grows past it is dropped and
// onOverflow is called.
export function createLineReader(onLine, { maxLength = Infinity, onOverflow } = {}) {
  let pieces = [];
  let pending = 0;
  return (text) => {
    let start = 0;
    for (let newline = text.indexOf("\n"); newline >= 0; newline = text.indexOf("\n", start)) {
      pieces.push(text.slice(start, newline));
      const line = pieces.join("");
      pieces = [];
      pending = 0;
      start = newline + 1;
      onLine(line);
    }
    if (start < text.length) {
      pieces.push(start === 0 ? text : text.slice(start));
      pending += text.length - start;
    }
    if (pending > maxLength) {
      pieces = [];
      pending = 0;
      onOverflow?.();
    }
  };
}
