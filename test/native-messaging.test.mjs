import assert from "node:assert/strict";
import { test } from "node:test";
import { createLineReader, createMessageReader, encodeMessage } from "../src/native-messaging.mjs";

test("a message survives encoding and decoding", () => {
  const received = [];
  createMessageReader((message) => received.push(message))(encodeMessage({ op: "ping", text: "héllo" }));
  assert.deepEqual(received, [{ op: "ping", text: "héllo" }]);
});

test("messages split across chunks and batched in one chunk are both decoded", () => {
  const received = [];
  const read = createMessageReader((message) => received.push(message));
  const frames = Buffer.concat([encodeMessage({ id: 1 }), encodeMessage({ id: 2 }), encodeMessage({ id: 3 })]);
  read(frames.subarray(0, 3));
  read(frames.subarray(3, 20));
  read(frames.subarray(20));
  assert.deepEqual(received, [{ id: 1 }, { id: 2 }, { id: 3 }]);
});


test("a message that arrives in a few thousand small chunks is joined once, not once per chunk", () => {
  const frame = encodeMessage({ op: "cdp.send", text: "x".repeat(4_000_000) });
  const received = [];
  const read = createMessageReader((message) => received.push(message));
  const joins = [];
  const concat = Buffer.concat;
  Buffer.concat = (...args) => {
    joins.push(args[0].length);
    return concat(...args);
  };
  try {
    for (let offset = 0; offset < frame.length; offset += 1000) read(frame.subarray(offset, offset + 1000));
  } finally {
    Buffer.concat = concat;
  }
  assert.equal(received.length, 1);
  assert.equal(received[0].text.length, 4_000_000);
  assert.ok(joins.length <= 2, `joined ${joins.length} times`);
});

test("a header split across chunks is read, and several messages in one chunk need no joining", () => {
  const frames = [encodeMessage({ id: 1 }), encodeMessage({ id: 2 }), encodeMessage({ id: 3 })];
  const received = [];
  const read = createMessageReader((message) => received.push(message));
  read(frames[0].subarray(0, 1));
  read(frames[0].subarray(1, 2));
  read(frames[0].subarray(2));
  assert.deepEqual(received, [{ id: 1 }]);
  read(Buffer.concat([frames[1], frames[2]]));
  assert.deepEqual(received, [{ id: 1 }, { id: 2 }, { id: 3 }]);
});

test("a message cut off exactly at the end of a frame, and an empty remainder, are handled", () => {
  const received = [];
  const read = createMessageReader((message) => received.push(message));
  const frame = encodeMessage({ id: 1 });
  read(frame);
  read(Buffer.alloc(0));
  read(encodeMessage({ id: 2 }));
  assert.deepEqual(received, [{ id: 1 }, { id: 2 }]);
});

test("lines split across chunks, several lines in one chunk, and a line that ends a chunk are all read", () => {
  const lines = [];
  const read = createLineReader((line) => lines.push(line));
  read('{"a":');
  read("1}\n{\"b\":2}\n{\"c\"");
  read(":3}\n");
  read("\n");
  read("tail without newline");
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}', '{"c":3}', ""]);
  read("\n");
  assert.equal(lines.at(-1), "tail without newline");
});

test("a line of several megabytes in small chunks is read without searching all of it again each time", () => {
  const line = JSON.stringify({ text: "y".repeat(8_000_000) });
  const lines = [];
  const read = createLineReader((found) => lines.push(found));
  const started = Date.now();
  for (let offset = 0; offset < line.length; offset += 1000) read(line.slice(offset, offset + 1000));
  read("\n");
  assert.equal(lines.length, 1);
  assert.equal(lines[0].length, line.length);
  assert.ok(Date.now() - started < 1500, "searching it all again for every chunk would take many seconds");
});

test("a line that grows past maxLength is dropped, and reading carries on", () => {
  const lines = [];
  let overflows = 0;
  const read = createLineReader((line) => lines.push(line), { maxLength: 100, onOverflow: () => overflows++ });
  read("x".repeat(60));
  read("x".repeat(60));
  assert.equal(overflows, 1);
  read("fine\n");
  assert.deepEqual(lines, ["fine"]);
});
