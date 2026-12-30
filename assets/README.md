# Brand icons

`scripts/export-brand-icons.ts` draws the Workmoor mark and renders every icon in this folder from it:

- `dev/`: development builds. The web icons are also copied to `apps/web/public`.
- `nightly/`: nightly channel builds.
- `prod/`: release builds.

The macOS packager renders the channel’s 1024px PNG to an ICNS with `sips` and `iconutil`. The React mark and both DMG backgrounds use the same 92 × 64 path.

To change the mark or a channel's colors, edit that script and run `vp run icons:export`.
