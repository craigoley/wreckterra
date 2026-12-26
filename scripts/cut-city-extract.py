#!/usr/bin/env python3
"""Cut one pinned tour city's square out of an OpenStreetMap extract (developer time only).

    pip install osmium
    python3 scripts/cut-city-extract.py <extract.osm.pbf> <south,west,north,east> <extract URL> <retrieved YYYY-MM-DD> <out.json>

It selects what the Overpass query in scripts/osm-selection.mjs selects: ways tagged building, building:part,
highway or leisure=park that touch the square, building multipolygons with a way that does, every member way
and node of those, and natural=tree nodes inside it. A way touches the square when one of its nodes is inside
or one of its segments crosses it, which is Overpass's own rule. Nodes and ways pulled in only as members
carry no tags. Nothing is invented, moved or simplified. Feed the result to
`node scripts/acquire-city.mjs <id> --from-extract <out.json>`.
Pass --railways to select railway ways and their nodes instead, then use --railways-from-extract.
For railways, an archived Overpass JSON response with `out geom` can also supply ways and node coordinates.
"""
import argparse
import hashlib
import json
from pathlib import Path

import osmium


def wanted(tags):
    return "building" in tags or "building:part" in tags or "highway" in tags or tags.get("leisure") == "park"


def wanted_railway(tags):
    return tags.get("railway") in {"rail", "subway", "light_rail", "monorail", "tram"}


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


def cut_overpass_railways(path, box):
    with open(path, encoding="utf-8") as handle:
        data = json.load(handle)
    if data.get("remark"):
        raise SystemExit(f"incomplete Overpass extract: {data['remark']}")
    nodes, ways = {}, []
    for way in data["elements"]:
        tags = way.get("tags", {})
        if way["type"] != "way" or not wanted_railway(tags):
            continue
        refs = way["nodes"]
        points = [(p["lat"], p["lon"]) for p in way["geometry"]]
        if len(refs) != len(points):
            raise SystemExit(f"way {way['id']} has incomplete node geometry")
        if not any(crosses(a, b, box) for a, b in zip(points, points[1:])):
            continue
        for ref, point in zip(refs, points):
            if nodes.setdefault(ref, point) != point:
                raise SystemExit(f"node {ref} has inconsistent coordinates")
        ways.append({"type": "way", "id": way["id"], "nodes": refs, "tags": tags})
    elements = [{"type": "node", "id": i, "lat": lat, "lon": lon} for i, (lat, lon) in sorted(nodes.items())]
    elements.extend(sorted(ways, key=lambda way: way["id"]))
    return elements, data["osm3s"]["timestamp_osm_base"]


def cut(path, box, railways=False):
    south, west, north, east = box
    # A margin of about 5 km keeps the node table small; a way that touches the square and has a node
    # outside the margin is completed by the second pass.
    margin = 0.05
    near, trees, ways, members = {}, {}, {}, {}
    select_way = wanted_railway if railways else wanted
    # Relations stand after the ways in a file, so the shapes made of several ways are looked up first.
    shapes = {} if railways else {
        obj.id: ([(m.type, m.ref, m.role) for m in obj.members], dict(obj.tags))
        for obj in osmium.FileProcessor(path, osmium.osm.RELATION)
        if "building" in obj.tags and obj.tags.get("type") == "multipolygon"
    }
    parts_of_shapes = {ref for listed, _ in shapes.values() for kind, ref, _ in listed if kind == "w"}
    for obj in osmium.FileProcessor(path, osmium.osm.NODE | osmium.osm.WAY):
        if obj.is_node():
            lat, lon = round(obj.location.lat, 7), round(obj.location.lon, 7)
            if south - margin <= lat <= north + margin and west - margin <= lon <= east + margin:
                near[obj.id] = (lat, lon)
                if not railways and obj.tags.get("natural") == "tree" and south <= lat <= north and west <= lon <= east:
                    trees[obj.id] = dict(obj.tags)
        elif select_way(obj.tags) or obj.id in parts_of_shapes:
            refs = [n.ref for n in obj.nodes]
            points = [near.get(ref) for ref in refs]
            touches = any(a and b and crosses(a, b, box) for a, b in zip(points, points[1:]))
            if touches and select_way(obj.tags):
                ways[obj.id] = (refs, dict(obj.tags))
            if obj.id in parts_of_shapes:
                members[obj.id] = (refs, touches)
    shapes = {i: shape for i, shape in shapes.items() if any(k == "w" and ref in members and members[ref][1] for k, ref, _ in shape[0])}
    for listed, _ in shapes.values():
        for kind, ref, _ in listed:
            if kind == "w" and ref in members and ref not in ways:
                ways[ref] = (members[ref][0], {})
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
    elements += [{"type": "way", "id": i, "nodes": refs, **({"tags": tags} if tags else {})} for i, (refs, tags) in sorted(ways.items())]
    kinds = {"n": "node", "w": "way", "r": "relation"}
    elements += [
        {"type": "relation", "id": i, "members": [{"type": kinds[k], "ref": ref, "role": role} for k, ref, role in listed], "tags": tags}
        for i, (listed, tags) in sorted(shapes.items())
    ]
    return elements


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path")
    parser.add_argument("box_text")
    parser.add_argument("url")
    parser.add_argument("retrieved")
    parser.add_argument("out")
    parser.add_argument("--railways", action="store_true")
    args = parser.parse_args()
    path, box_text, url, retrieved, out = args.path, args.box_text, args.url, args.retrieved, args.out
    box = tuple(float(part) for part in box_text.split(","))
    with open(path, "rb") as handle:
        digest = hashlib.file_digest(handle, "sha256").hexdigest()
    if args.railways and Path(path).suffix == ".json":
        elements, timestamp = cut_overpass_railways(path, box)
    else:
        header = osmium.io.Reader(path, osmium.osm.NOTHING).header()
        elements = cut(path, box, args.railways)
        timestamp = header.get("osmosis_replication_timestamp") or "unknown"
    source = {"url": url, "retrievedAt": retrieved, "extractSha256": digest,
              "dataTimestamp": timestamp,
              "bbox": dict(zip(("south", "west", "north", "east"), box))}
    with open(out, "w", encoding="utf-8") as handle:
        json.dump({"source": source, "elements": elements}, handle, ensure_ascii=False)
    print(f"{out}: {len(elements)} elements, {sum(e['type'] == 'way' for e in elements)} ways, data {source['dataTimestamp']}")


if __name__ == "__main__":
    main()
