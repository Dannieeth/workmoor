#!/usr/bin/env node
/**
 * Renders the tracked app and web icons of every channel from the one mark below.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import sharp from "sharp";

import { BRAND_ASSET_PATHS, DEVELOPMENT_PUBLIC_ICON_OVERRIDES } from "./lib/brand-assets.ts";

const MARK = `<path fill="MARK_COLOR" d="M0 0H17L29 42L40 13H52L63 42L75 0H92L72 64H56L46 38L36 64H20Z"/>`;

const WINDOWS_ICON_SIZES = [16, 24, 32, 48, 64, 128, 256] as const;
const FAVICON_SIZES = [16, 32, 48] as const;

interface Channel {
  readonly background: readonly [string, string];
  readonly mark: string;
  readonly mac: string;
  readonly universal: string;
  readonly windows: string;
  readonly favicon: string;
  readonly web: ReadonlyArray<readonly [size: number, path: string]>;
}

const CHANNELS: ReadonlyArray<Channel> = [
  {
    background: ["#143D55", "#081B2C"],
    mark: "#67E8F9",
    mac: BRAND_ASSET_PATHS.developmentDesktopIconPng,
    universal: BRAND_ASSET_PATHS.developmentUniversalIconPng,
    windows: BRAND_ASSET_PATHS.developmentWindowsIconIco,
    favicon: BRAND_ASSET_PATHS.developmentWebFaviconIco,
    web: [
      [16, BRAND_ASSET_PATHS.developmentWebFavicon16Png],
      [32, BRAND_ASSET_PATHS.developmentWebFavicon32Png],
      [180, BRAND_ASSET_PATHS.developmentWebAppleTouchIconPng],
      [192, BRAND_ASSET_PATHS.developmentWebIcon192Png],
      [512, BRAND_ASSET_PATHS.developmentWebIcon512Png],
    ],
  },
  {
    background: ["#342759", "#100F24"],
    mark: "#82F4CD",
    mac: BRAND_ASSET_PATHS.nightlyMacIconPng,
    universal: BRAND_ASSET_PATHS.nightlyLinuxIconPng,
    windows: BRAND_ASSET_PATHS.nightlyWindowsIconIco,
    favicon: BRAND_ASSET_PATHS.nightlyWebFaviconIco,
    web: [
      [16, BRAND_ASSET_PATHS.nightlyWebFavicon16Png],
      [32, BRAND_ASSET_PATHS.nightlyWebFavicon32Png],
      [180, BRAND_ASSET_PATHS.nightlyWebAppleTouchIconPng],
      [192, BRAND_ASSET_PATHS.nightlyWebIcon192Png],
      [512, BRAND_ASSET_PATHS.nightlyWebIcon512Png],
    ],
  },
  {
    background: ["#1C2B2A", "#0B1211"],
    mark: "#5EEAD4",
    mac: BRAND_ASSET_PATHS.productionMacIconPng,
    universal: BRAND_ASSET_PATHS.productionLinuxIconPng,
    windows: BRAND_ASSET_PATHS.productionWindowsIconIco,
    favicon: BRAND_ASSET_PATHS.productionWebFaviconIco,
    web: [
      [16, BRAND_ASSET_PATHS.productionWebFavicon16Png],
      [32, BRAND_ASSET_PATHS.productionWebFavicon32Png],
      [180, BRAND_ASSET_PATHS.productionWebAppleTouchIconPng],
      [192, BRAND_ASSET_PATHS.productionWebIcon192Png],
      [512, BRAND_ASSET_PATHS.productionWebIcon512Png],
    ],
  },
];

/** `body` is the drawn square's size on the 1024 canvas; macOS expects a transparent margin. */
function iconSvg(channel: Channel, body: number, radius: number): Buffer {
  const inset = (1024 - body) / 2;
  const scale = (body * 0.72) / 92;
  const x = (1024 - 92 * scale) / 2;
  const y = (1024 - 64 * scale) / 2;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024">
  <defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
    <stop stop-color="${channel.background[0]}"/><stop offset="1" stop-color="${channel.background[1]}"/>
  </linearGradient></defs>
  <rect x="${inset}" y="${inset}" width="${body}" height="${body}" rx="${radius}" fill="url(#bg)"/>
  <g transform="translate(${x} ${y}) scale(${scale})">${MARK.replace("MARK_COLOR", channel.mark)}</g>
</svg>`);
}

const renderPng = (svg: Buffer, size: number) =>
  Effect.promise(() => sharp(svg).resize(size, size).png({ compressionLevel: 9 }).toBuffer());

const renderIco = Effect.fn("renderIco")(function* (svg: Buffer, sizes: ReadonlyArray<number>) {
  const images = yield* Effect.forEach(sizes, (size) => renderPng(svg, size));
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach((image, index) => {
    const entry = 6 + 16 * index;
    const size = sizes[index]! % 256;
    header.writeUInt8(size, entry);
    header.writeUInt8(size, entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(image.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += image.length;
  });
  return Buffer.concat([header, ...images]);
});

const exportBrandIcons = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const write = (relativePath: string, contents: Uint8Array) =>
    fs.writeFile(path.join(repoRoot, relativePath), contents);

  for (const channel of CHANNELS) {
    const square = iconSvg(channel, 1024, 200);
    yield* write(channel.universal.replace("-universal-1024.png", ".svg"), square);
    yield* write(channel.universal, yield* renderPng(square, 1024));
    yield* write(channel.mac, yield* renderPng(iconSvg(channel, 824, 185), 1024));
    yield* write(channel.windows, yield* renderIco(square, WINDOWS_ICON_SIZES));
    yield* write(channel.favicon, yield* renderIco(square, FAVICON_SIZES));
    for (const [size, target] of channel.web) {
      yield* write(target, yield* renderPng(square, size));
    }
  }
  yield* Effect.forEach(DEVELOPMENT_PUBLIC_ICON_OVERRIDES, (icon) =>
    fs.copyFile(
      path.join(repoRoot, icon.sourceRelativePath),
      path.join(repoRoot, icon.targetRelativePath),
    ),
  );
});

NodeRuntime.runMain(exportBrandIcons.pipe(Effect.provide(NodeServices.layer)));
