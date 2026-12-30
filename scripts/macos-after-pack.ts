import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeModule from "node:module";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import Plist from "plist";
import { patchMachOUuids } from "./lib/macos-macho-uuid.ts";

interface AfterPackContext {
  readonly appOutDir: string;
  readonly packager: { readonly appInfo: { readonly productFilename: string } };
}

const prepareServerCompileCache: (context: AfterPackContext) => Promise<void> =
  NodeModule.createRequire(import.meta.url)("./prepare-server-compile-cache.cjs");

// A fixed mtime keeps an unchanged loose asset's ZIP entry byte-identical across builds,
// so the Mac updater can reuse it instead of downloading it again.
// Seconds since the epoch, as `utimes` takes them.
const assetModifiedTime = Date.UTC(2000, 0, 1, 12) / 1000;

class UnpackedAssetsSymlinkError extends Schema.TaggedError<UnpackedAssetsSymlinkError>()(
  "UnpackedAssetsSymlinkError",
  { path: Schema.String },
) {
  override get message() {
    return `Unexpected symlink in unpacked client assets: ${this.path}`;
  }
}

class ServerCompileCacheError extends Schema.TaggedError<ServerCompileCacheError>()(
  "ServerCompileCacheError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Preparing the server compile cache failed";
  }
}

const pinUnpackedAssetTimes = Effect.fn("pinUnpackedAssetTimes")(function* (
  context: AfterPackContext,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const assets = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
    "Contents/Resources/app.asar.unpacked/apps/server/dist/client/assets",
  );
  const actual = yield* fs
    .realPath(assets)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
  if (actual === undefined) return;
  const expected = path.join(
    yield* fs.realPath(context.appOutDir),
    path.relative(context.appOutDir, assets),
  );
  // Never follow a staged link out of the build tree.
  if (actual !== expected) return yield* new UnpackedAssetsSymlinkError({ path: assets });
  for (const entry of yield* fs.readDirectoryEntries(actual)) {
    // Directory entries report symlinks as their own type, so `utimes` only touches regular files.
    if (entry.type === "File") {
      yield* fs.utimes(path.join(actual, entry.name), assetModifiedTime, assetModifiedTime);
    }
  }
});

class MachOUuidError extends Schema.TaggedError<MachOUuidError>()("MachOUuidError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message() {
    return `Cannot assign Mach-O UUID in ${this.path}: ${String(this.cause)}`;
  }
}

const decodeBundle = Schema.decodeUnknownSync(
  Schema.Struct({
    CFBundleIdentifier: Schema.NonEmptyString,
    CFBundleExecutable: Schema.NonEmptyString,
  }),
);

const assignExecutableUuids = Effect.fn("assignExecutableUuids")(function* (
  context: AfterPackContext,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const app = path.join(
    yield* fs.realPath(context.appOutDir),
    `${context.packager.appInfo.productFilename}.app`,
  );
  const frameworks = path.join(app, "Contents/Frameworks");
  const helpers = (yield* fs.readDirectory(frameworks))
    .filter((name) => name.includes("Helper") && name.endsWith(".app"))
    .map((name) => path.join(frameworks, name));
  for (const bundle of [app, ...helpers]) {
    const xml = yield* fs.readFileString(path.join(bundle, "Contents/Info.plist"));
    const info = yield* Effect.try({
      try: () => decodeBundle(Plist.parse(xml)),
      catch: (cause) => new MachOUuidError({ path: bundle, cause }),
    });
    const executable = path.join(bundle, "Contents/MacOS", info.CFBundleExecutable);
    if (
      path.basename(info.CFBundleExecutable) !== info.CFBundleExecutable ||
      (yield* fs.realPath(executable)) !== executable
    ) {
      return yield* new MachOUuidError({
        path: executable,
        cause: "Unexpected executable path or symlink",
      });
    }
    const bytes = yield* fs.readFile(executable);
    const patched = yield* Effect.try({
      try: () => patchMachOUuids(bytes, info.CFBundleIdentifier, path.relative(app, executable)),
      catch: (cause) => new MachOUuidError({ path: executable, cause }),
    });
    yield* fs.writeFile(executable, patched);
  }
});

const afterPackEffect = Effect.fn("macosAfterPack")(function* (context: AfterPackContext) {
  yield* pinUnpackedAssetTimes(context);
  yield* Effect.tryPromise({
    try: () => prepareServerCompileCache(context),
    catch: (cause) => new ServerCompileCacheError({ cause }),
  });
  // Universal builds run this hook for both temporary apps and again for the merged app.
  if (!/-(x64|arm64)-temp$/.test(context.appOutDir)) yield* assignExecutableUuids(context);
});

export default function afterPack(context: AfterPackContext): Promise<void> {
  return afterPackEffect(context).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);
}
