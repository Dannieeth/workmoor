import { assert, it } from "@effect/vitest";
import { patchMachOUuids } from "./macos-macho-uuid.ts";

function thin(little = true) {
  const bytes = Buffer.alloc(64);
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  [0xfeedfacf, little ? 0x100000c : 0x1000007, 0, 2, 2, 32, 0, 0, 0x99, 8, 0x1b, 24].forEach(
    (value, index) => view.setUint32(index * 4, value, little),
  );
  bytes.write("4c4c44a755553144a134f395154c59c7", 48, "hex");
  return bytes;
}

const patch = (bytes: Buffer) =>
  patchMachOUuids(bytes, "com.workmoor.desktop", "Contents/MacOS/Workmoor");

it("changes only LC_UUID and derives a stable v5 UUID per bundle, executable and input", () => {
  const input = thin();
  const output = patch(input);
  assert.deepEqual(output.subarray(0, 48), input.subarray(0, 48));
  assert.notDeepEqual(output, input);
  assert.equal(output[54]! >> 4, 5);
  assert.equal(output[56]! >> 6, 2);
  assert.deepEqual(patch(thin()), output);
  assert.notDeepEqual(
    patchMachOUuids(input, "com.t6tools.t6code", "Contents/MacOS/Workmoor"),
    output,
  );
  assert.notDeepEqual(
    patchMachOUuids(input, "com.workmoor.desktop", "Contents/MacOS/Helper"),
    output,
  );
  input[63] = 0;
  assert.notDeepEqual(patch(input), output);
});

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])("patches both fat slices (wide=%s, little=%s)", (wide, little) => {
  const bytes = Buffer.alloc(256);
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  view.setUint32(0, wide ? 0xcafebabf : 0xcafebabe, little);
  view.setUint32(4, 2, little);
  for (const index of [0, 1]) {
    const at = 8 + index * (wide ? 32 : 20);
    const start = 128 + index * 64;
    view.setUint32(at, index ? 0x1000007 : 0x100000c, little);
    if (wide) {
      view.setBigUint64(at + 8, BigInt(start), little);
      view.setBigUint64(at + 16, 64n, little);
    } else {
      view.setUint32(at + 8, start, little);
      view.setUint32(at + 12, 64, little);
    }
    thin(index === 0).copy(bytes, start);
  }
  const output = patch(bytes);
  assert.deepEqual(output.subarray(0, 176), bytes.subarray(0, 176));
  assert.deepEqual(output.subarray(176, 192), patch(thin()).subarray(48));
  assert.deepEqual(output.subarray(192, 240), bytes.subarray(192, 240));
  assert.notDeepEqual(output.subarray(240), bytes.subarray(240));
  assert.notDeepEqual(output.subarray(240), output.subarray(176, 192));
  view.setUint32(4, 99, little);
  assert.throws(() => patch(bytes), /architecture table/);
});

it("rejects malformed binaries and missing or malformed UUID commands", () => {
  assert.throws(() => patch(Buffer.alloc(64)), /Mach-O/);
  assert.throws(() => patch(thin().subarray(0, 63)), /Truncated/);
  const bytes = thin();
  bytes.writeUInt32LE(1, 40);
  assert.throws(() => patch(bytes), /Missing LC_UUID/);
  bytes.writeUInt32LE(0x1b, 40);
  bytes.writeUInt32LE(16, 44);
  assert.throws(() => patch(bytes), /Invalid or duplicate LC_UUID/);
});
