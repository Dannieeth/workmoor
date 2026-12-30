// oxlint-disable-next-line effecttsgo/node-builtin-import -- UUID v5 uses a synchronous SHA-1 digest.
import * as NodeCrypto from "node:crypto";

const urlNamespace = Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex");

function uuidOffset(slice: Buffer) {
  if (slice.length < 32) throw new Error("Truncated Mach-O header");
  const magic = slice.readUInt32BE();
  const little = magic === 0xcffaedfe;
  if (!little && magic !== 0xfeedfacf) throw new Error("Expected a 64-bit Mach-O executable");
  const view = new DataView(slice.buffer, slice.byteOffset, slice.length);
  const count = view.getUint32(16, little);
  const end = 32 + view.getUint32(20, little);
  if (end > slice.length) throw new Error("Truncated Mach-O load commands");
  let cursor = 32;
  let uuid;
  for (let i = 0; i < count; i++) {
    if (cursor + 8 > end) throw new Error("Truncated Mach-O load command");
    const cmd = view.getUint32(cursor, little);
    const size = view.getUint32(cursor + 4, little);
    if (size < 8 || size % 8 !== 0 || cursor + size > end)
      throw new Error("Invalid Mach-O command size");
    if (cmd === 0x1b) {
      if (size !== 24 || uuid !== undefined) throw new Error("Invalid or duplicate LC_UUID");
      uuid = cursor + 8;
    }
    cursor += size;
  }
  if (cursor !== end) throw new Error("Inconsistent Mach-O load command size");
  if (uuid === undefined) throw new Error("Missing LC_UUID in Mach-O executable");
  return { offset: uuid, cpu: view.getUint32(4, little) };
}

function slices(file: Buffer) {
  if (file.length < 8) throw new Error("Truncated Mach-O header");
  const magic = file.readUInt32BE();
  const wide = magic === 0xcafebabf || magic === 0xbfbafeca;
  if (!wide && magic !== 0xcafebabe && magic !== 0xbebafeca) return [file];
  const little = magic === 0xbebafeca || magic === 0xbfbafeca;
  const view = new DataView(file.buffer, file.byteOffset, file.length);
  const count = view.getUint32(4, little);
  const stride = wide ? 32 : 20;
  const tableEnd = 8 + count * stride;
  if (!count || tableEnd > file.length) throw new Error("Invalid fat Mach-O architecture table");
  const read = (at: number) =>
    wide ? Number(view.getBigUint64(at, little)) : view.getUint32(at, little);
  const result: Buffer[] = [];
  for (let at = 8; at < tableEnd; at += stride) {
    const start = read(at + 8);
    const end = start + read(at + (wide ? 16 : 12));
    if (
      start < tableEnd ||
      end > file.length ||
      result.some(
        (other) =>
          start + file.byteOffset < other.byteOffset + other.length &&
          end + file.byteOffset > other.byteOffset,
      )
    )
      throw new Error("Invalid or overlapping fat Mach-O slice");
    result.push(file.subarray(start, end));
  }
  return result;
}

// macOS local network privacy identifies apps partly by executable UUID (Apple TN3179).
export function patchMachOUuids(bytes: Uint8Array, bundleId: string, relativePath: string) {
  const output = Buffer.from(bytes);
  for (const [index, slice] of slices(output).entries()) {
    const { offset, cpu } = uuidOffset(slice);
    const original = slice.toString("hex", offset, offset + 16);
    const name = JSON.stringify([bundleId, original, cpu, index, relativePath]);
    const uuid = NodeCrypto.createHash("sha1").update(urlNamespace).update(name).digest();
    uuid.writeUInt8((uuid.readUInt8(6) & 0x0f) | 0x50, 6);
    uuid.writeUInt8((uuid.readUInt8(8) & 0x3f) | 0x80, 8);
    uuid.copy(slice, offset, 0, 16);
  }
  return output;
}
