import type { CityData } from "./city-compiler";

/**
 * The junctions of the largest set of streets that a car can drive between without leaving the bounds. A river, a square
 * without cars or the edge of the district can cut the others off, so a match starts and keeps its pickups here.
 */
export function mainStreets({ graph, bounds }: Pick<CityData, "graph" | "bounds">): Set<number> {
  const inside = graph.nodes.map((n) => n.x > bounds.minX && n.x < bounds.maxX && n.z > bounds.minZ && n.z < bounds.maxZ);
  const parent = graph.nodes.map((_, i) => i);
  const rootOf = (i: number): number => {
    let at = i;
    while (parent[at] !== at) at = parent[at] = parent[parent[at]!]!;
    return at;
  };
  const edges = graph.edges.filter((e) => inside[e.from] && inside[e.to]);
  for (const e of edges) parent[rootOf(e.from)] = rootOf(e.to);
  const length = new Map<number, number>();
  for (const e of edges) length.set(rootOf(e.from), (length.get(rootOf(e.from)) ?? 0) + e.length);
  const [main] = [...length].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0] ?? [-1];
  return new Set(graph.nodes.flatMap((_, i) => (inside[i] && rootOf(i) === main ? [i] : [])));
}
