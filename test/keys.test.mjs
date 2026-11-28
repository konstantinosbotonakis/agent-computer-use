import assert from "node:assert/strict";
import { test } from "node:test";
import { parseKeyCombo } from "../src/keys.mjs";

test("Enter types a carriage return", () => {
  const { keyDown, keyUp } = parseKeyCombo("Enter", "linux");
  assert.equal(keyDown.type, "keyDown");
  assert.equal(keyDown.text, "\r");
  assert.equal(keyDown.windowsVirtualKeyCode, 13);
  assert.equal(keyUp.type, "keyUp");
});

test("a shortcut with Meta sends no text and maps to an editing command on macOS", () => {
  const { keyDown } = parseKeyCombo("Meta+a", "darwin");
  assert.equal(keyDown.type, "rawKeyDown");
  assert.equal(keyDown.text, undefined);
  assert.equal(keyDown.modifiers, 4);
  assert.equal(keyDown.code, "KeyA");
  assert.deepEqual(keyDown.commands, ["selectAll"]);
});

test("Windows uses Control shortcuts like Linux, with no macOS editing commands", () => {
  for (const combo of ["Control+a", "Control+c", "Control+v", "Meta+a", "Meta+Shift+z"]) {
    assert.deepEqual(parseKeyCombo(combo, "win32"), parseKeyCombo(combo, "linux"), combo);
    assert.equal(parseKeyCombo(combo, "win32").keyDown.commands, undefined, combo);
  }
  const { keyDown } = parseKeyCombo("Control+a", "win32");
  assert.equal(keyDown.type, "rawKeyDown");
  assert.equal(keyDown.modifiers, 2);
  assert.equal(keyDown.code, "KeyA");
});

test("Shift alone still types its character", () => {
  const { keyDown } = parseKeyCombo("Shift+A", "linux");
  assert.equal(keyDown.text, "A");
  assert.equal(keyDown.modifiers, 8);
});

test("unknown keys and modifiers are rejected", () => {
  assert.throws(() => parseKeyCombo("Hyper+a"), /Unknown modifier/);
  assert.throws(() => parseKeyCombo("NotAKey"), /Unknown key/);
});
