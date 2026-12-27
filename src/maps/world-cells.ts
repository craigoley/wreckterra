import { cityCacheKey, POINT_DECIMALS, roundPoint, type LatLon } from "./city-cache";
import { project } from "./city-compiler";
import { LIVE_HALF_SIZE_M, liveCityPointProblem, squareBox } from "./tile-city";
import { cos } from "../sim/exact-math";

export const OVERLAP_M = 40;
export const HANDOFF_HYSTERESIS_M = 10;
export const WORLD_DRIVE_RADIUS_CELLS = 8;
export const MAX_SQUARES_IN_MEMORY = 4;

const GRID = Number(`1e${POINT_DECIMALS}`);
const MAX_STEP_M = 2 * (LIVE_HALF_SIZE_M - OVERLAP_M);
const [METRES_PER_DEGREE] = project(0, 1, { lat: 0, lon: 0 });
const longitudeScale = (lat: number) => cos(lat * Math.PI / 180);

interface Position { x: number; z: number }
interface CellOffset extends Position { eastScale: number }

export interface WorldCell {
  ok: true;
  i: number;
  j: number;
  center: LatLon;
  key: string;
  offset: CellOffset;
  stepMetres: Position;
}

/** i increases east, j increases south, as in the city compiler's local axes. */
export function createCellLattice(origin: LatLon & { name?: string }) {
  const center = roundPoint(origin);
  const latStep = Math.floor(MAX_STEP_M * GRID / METRES_PER_DEGREE);
  const originScale = longitudeScale(center.lat);
  // A longitude step gets wider toward the equator. Budget for the widest row in this drive.
  const closestToEquator = Math.max(0, Math.abs(center.lat) - latStep * WORLD_DRIVE_RADIUS_CELLS / GRID);
  const lonStep = Math.floor(MAX_STEP_M * GRID / (METRES_PER_DEGREE * longitudeScale(closestToEquator)));
  const zStepM = latStep * METRES_PER_DEGREE / GRID;
  const originXStepM = lonStep * METRES_PER_DEGREE * originScale / GRID;

  return {
    neighbourCell(i: number, j: number): WorldCell | { ok: false; reason: string } {
      if (Math.abs(i) > WORLD_DRIVE_RADIUS_CELLS || Math.abs(j) > WORLD_DRIVE_RADIUS_CELLS) {
        return { ok: false, reason: `This is as far as World Drive reaches from ${origin.name ?? "this place"}.` };
      }
      const point = roundPoint({ lat: center.lat - j * latStep / GRID, lon: center.lon + i * lonStep / GRID });
      const problem = liveCityPointProblem(point);
      if (problem) return { ok: false, reason: problem };
      const box = squareBox(point, LIVE_HALF_SIZE_M);
      if ((i !== 0 || j !== 0) && (box.west < -180 || box.east > 180)) {
        return { ok: false, reason: "World Drive cannot cross the antimeridian." };
      }
      const [x, z] = project(point.lat, point.lon, center);
      const eastScale = longitudeScale(point.lat) / originScale;
      return {
        ok: true, i, j, center: point, key: cityCacheKey(point),
        offset: { x, z, eastScale }, stepMetres: { x: originXStepM * eastScale, z: zStepM },
      };
    },
  };
}

export function reanchorLattice(cell: WorldCell, name?: string) {
  const lattice = createCellLattice({ ...cell.center, name });
  const anchor = lattice.neighbourCell(0, 0);
  return anchor.ok ? { ok: true as const, lattice, cell: anchor } : anchor;
}

export function handoffFor(position: Position, stepMetres: Position): { di: number; dj: number } | null {
  const di = Math.abs(position.x) > stepMetres.x / 2 + HANDOFF_HYSTERESIS_M ? Math.sign(position.x) : 0;
  const dj = Math.abs(position.z) > stepMetres.z / 2 + HANDOFF_HYSTERESIS_M ? Math.sign(position.z) : 0;
  return di || dj ? { di, dj } : null;
}

/** Translate through the common projection. Each city's east scale uses its own latitude. */
export function carryOver<Car extends Position>(car: Car, fromOffset: CellOffset, toOffset: CellOffset): Car {
  return {
    ...car,
    x: (car.x / fromOffset.eastScale + fromOffset.x - toOffset.x) * toOffset.eastScale,
    z: car.z + fromOffset.z - toOffset.z,
  };
}
