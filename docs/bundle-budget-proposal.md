# Bundle budgets: servicepro and admin are over before CP1. Proposal

The checkpoint gate builds every web app when `shared/` changes, and sums the gzipped size (level 9) of every `.js` and `.css` file in `dist/`. That includes chunks that only load lazily. CP1 changes `shared/`, so all three apps are built.

## Measured

These are clean builds from a copy of the tree with no `.env` files. They are measured exactly as `tools/checkpoint-gate/run.js` measures them.

| App | `HEAD` (aecfd361) | With the CP1 changes | Budget | Result |
|---|---|---|---|---|
| client | 1136.3 KB | 1136.9 KB | 1140 KB | passes |
| servicepro | 1114.7 KB | 1115.4 KB | 1100 KB | **over by 15.4 KB, already over at `HEAD`** |
| admin | 1088.4 KB | 1088.4 KB | 1080 KB | **over by 8.4 KB, already over at `HEAD`** |

CP1 adds at most 0.7 KB to any app.

## Where the size is

`vendor-map` (`mapbox-gl`) is about 45% of each app:

| App | mapbox-gl installed (lockfile) | `vendor-map` gzipped |
|---|---|---|
| client | 3.22.0 | 473.9 KB |
| servicepro | 3.31.0 | 514.4 KB |
| admin | 3.31.0 | 514.4 KB |

Each `package.json` asks for `^3.22.0`. servicepro's and admin's lockfiles resolved 3.31.0 when those apps were created, which is 40.5 KB heavier than client's 3.22.0.

Admin also ships a second map library, `leaflet` (`vendor-leaflet`, 41.9 KB). It is used in `admin/src/ui/map/tiles.js`, `admin/src/features/operations/areas/Zones.jsx`, `admin/src/features/fleet/NextHubMap.jsx`, and in Fleet's `HubMap.jsx` and `HubsMap.jsx`.

## Proposal 1 (recommended): use one mapbox-gl version across the web apps

Pin `mapbox-gl` to `3.22.0` in `servicepro/package.json` and `admin/package.json`, which is what client already runs, and refresh both lockfiles.

This was measured by building with client's 3.22.0 copy substituted for the bundled one. No source change was needed:

| App | Now | With mapbox-gl 3.22.0 | Budget |
|---|---|---|---|
| servicepro | 1115.4 KB | **1075.0 KB** | 1100 KB |
| admin | 1088.4 KB | **1048.0 KB** | 1080 KB |

Before doing it:
- Read the mapbox-gl changelog from 3.23 to 3.31 for security or bug fixes these apps rely on.
- Check every map screen in a browser: booking location picker, live tracking, nearby bikes, and admin insights map.
- Running `npm install` needs network access, so it was not done here.

## Proposal 2: one map library in admin

Move the four leaflet screens to mapbox-gl, which admin already loads, and drop `leaflet`. This saves about 42 KB in admin. It is a larger change: zones, hub maps and the tile helper would need to be rewritten and checked in a browser.

## Not proposed

- **Raising the budgets or skipping the bundle check.** This was not done.
- **Lazy-loading the map.** The gate counts lazy chunks too, so lazy-loading would not change the measured figure (it is already its own chunk).
- **mapbox-gl's `esm` build.** It has no default export, so every `import mapboxgl from 'mapbox-gl'` would need to change. Its size was not measured.
