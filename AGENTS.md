# Wreckterra worker instructions

Build original vehicular combat for OleyArcade. Prioritize touch phones, then desktop and gamepads. Do not copy franchise names, characters, silhouettes, audio or assets.

Use the existing Remudero admission, task ownership, test runner and review gates. Check dispatch refs, run branches and API-confirmed merged task trailers before implementation. Never duplicate another build or clear its claims. A dispatch hold remains until its recorded prerequisite is positively verified.

Run `npm run typecheck`, `npm test`, `npm run build` and `npm run security` for relevant changes. Tests must have nonzero counts; fail on empty selection. Use one worker locally and preserve shared test slots. Record actual head SHA, command and outcome. Hosted checks, semantic review, merged source, deployment and live device acceptance are separate claims.

`npm run play` plays whole matches in a real browser (a phone upright, a phone on its side, a computer with a keyboard), drives at four real places, and writes what it saw to `play-report/`: `report.json` and pictures. It takes about five minutes. Run it when a change touches how a match looks or plays, and look at the pictures. `play.yml` runs the same on GitHub for every change to the game, and the fleet can start it there at any time. It is not a required check. It plays the Midtown that is in the build and the real places kept in `tests/places`, and never calls the public map servers. The scene is drawn in software there, so its frame times say nothing about how smooth the game is.

`npm run map-gaps` lists every kind of thing the maps hold at 16 sample places and how much of it the game draws, most common first. A kind at 0% is not drawn yet. Use it to pick the next kind of thing to draw at any address. It asks the public map files, so run it by hand and not in CI.

`tests/places` holds the answers of the map servers for a few real places. `tests/unit/kept-places.test.ts` builds each of them, checks that a car can reach every start and pickup and plays whole matches there, so a change that breaks real addresses fails in CI. When a change makes the game ask the maps for something new, that test names what is missing: keep the places again with `npm run keep-place`. Run that by hand only, because OpenFreeMap's terms forbid automatic collecting. No scheduled job may ask its tile servers.

Keep simulation fixed-tick, seeded and independent of React/rendering. Network authority, input and snapshot contracts must remain versionable. OSM-derived data requires source receipts, ODbL compliance and visible attribution. Public map/geocoding endpoints are not an unbounded runtime backend. No new paid service without authorization.

This starter is onboarding preparation, not WRECK-T1 implementation credit. Its garage is a preview; do not claim playable combat or geographic fidelity from it. Future plans must name real caller files and file only a qualified frontier. Preserve the broader roadmap without fabricated caller files or guard exceptions.

The simulation lives in `src/sim/`: `contracts.ts` holds the versioned input, event and snapshot shapes and the `LocalAuthority` interface; `world.ts` holds `createWorld` and the frame loop. They must not import React, the DOM or a renderer. `src/App.tsx` is the caller. Three and Rapier are not dependencies yet; the surface is an SVG top-down arena until they are added.
