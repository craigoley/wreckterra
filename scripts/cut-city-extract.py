#!/usr/bin/env python3
"""Cut one pinned tour city's square out of an OpenStreetMap .osm.pbf extract (developer time only).

    pip install osmium
    python3 scripts/cut-city-extract.py <extract.osm.pbf> <south,west,north,east> <extract URL> <retrieved YYYY-MM-DD> <out.json>

It selects what the Overpass query in scripts/acquire-city.mjs selects: ways tagged building, highway or
leisure=park that touch the square, every node of those ways, and natural=tree nodes inside it. A way touches
the square when one of its nodes is inside or one of its segments crosses it, which is Overpass's own rule.
Nodes pulled in only by a way carry no tags. Nothing is invented, moved or simplified. Feed the result to
`node scripts/acquire-city.mjs <id> --from-extract <out.json>`.
"""
import hashlib
import json
import sys

import osmium


def wanted(tags):
    return "building" in tags or "highway" in tags or tags.get("leisure") == "park"


def crosses(a, b, box):
    """Does the segment a-b (lat, lon) touch the box? Liang-Barsky clipping."""
    south, west, north, east = box
    enter, leave = 0.0, 1.0
    for start, delta, low, high in ((a[0], b[0] - a[0], south, north), (a[1], b[1] - a[1], west, east)):
        if delta == 0:
            if start < low or start > high:
                return False
            continue
        t1, t2 = (low - start) / delta, (high - start) / delta
        enter, leave = max(enter, min(t1, t2)), min(leave, max(t1, t2))
        if enter > leave:
            return False
    return True


def cut(path, box):
    south, west, north, east = box
    # A margin of about 5 km keeps the node table small; a way that touches the square and has a node
    # outside the margin is completed by the second pass.
    margin = 0.05
    near, trees, ways = {}, {}, {}
    for obj in osmium.FileProcessor(path, osmium.osm.NODE | osmium.osm.WAY):
        if obj.is_node():
            lat, lon = round(obj.location.lat, 7), round(obj.location.lon, 7)
            if south - margin <= lat <= north + margin and west - margin <= lon <= east + margin:
                near[obj.id] = (lat, lon)
                if obj.tags.get("natural") == "tree" and south <= lat <= north and west <= lon <= east:
                    trees[obj.id] = dict(obj.tags)
        elif wanted(obj.tags):
            refs = [n.ref for n in obj.nodes]
            points = [near.get(ref) for ref in refs]
            if any(a and b and crosses(a, b, box) for a, b in zip(points, points[1:])):
                ways[obj.id] = (refs, dict(obj.tags))
    missing = {ref for refs, _ in ways.values() for ref in refs} - near.keys()
    if missing:
        for obj in osmium.FileProcessor(path, osmium.osm.NODE).with_filter(osmium.filter.IdFilter(missing)):
            near[obj.id] = (round(obj.location.lat, 7), round(obj.location.lon, 7))
    used = {ref for refs, _ in ways.values() for ref in refs}
    # A city extract ends at its own edge, so a way there can name a node the file does not hold.
    absent = used - near.keys()
    if absent:
        raise SystemExit(f"{len(absent)} node(s) of the selected ways are not in the extract; refusing a partial cut")
    elements = [
        {"type": "node", "id": i, "lat": near[i][0], "lon": near[i][1], **({"tags": trees[i]} if i in trees else {})}
        for i in sorted(used | trees.keys())
    ]
    elements += [{"type": "way", "id": i, "nodes": refs, "tags": tags} for i, (refs, tags) in sorted(ways.items())]
    return elements


def main():
    path, box_text, url, retrieved, out = sys.argv[1:6]
    box = tuple(float(part) for part in box_text.split(","))
    with open(path, "rb") as handle:
        digest = hashlib.file_digest(handle, "sha256").hexdigest()
    header = osmium.io.Reader(path, osmium.osm.NOTHING).header()
    elements = cut(path, box)
    source = {"url": url, "retrievedAt": retrieved, "extractSha256": digest,
              "dataTimestamp": header.get("osmosis_replication_timestamp") or "unknown",
              "bbox": dict(zip(("south", "west", "north", "east"), box))}
    with open(out, "w", encoding="utf-8") as handle:
        json.dump({"source": source, "elements": elements}, handle, ensure_ascii=False)
    print(f"{out}: {len(elements)} elements, {sum(e['type'] == 'way' for e in elements)} ways, data {source['dataTimestamp']}")


if __name__ == "__main__":
    main()
