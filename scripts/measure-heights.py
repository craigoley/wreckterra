#!/usr/bin/env python3
"""Measure the buildings of a pinned city that OpenStreetMap gives no height, from a public laser survey (developer time only).

    pip install laspy lazrs numpy shapely
    python3 scripts/measure-heights.py chicago-loop USGS_LPC_IL_4County_Cook_2017_LAS_2019 2017 <retrieved YYYY-MM-DD>
    python3 scripts/measure-heights.py sf-downtown CA_SanFrancisco_1_B23 2023 <retrieved YYYY-MM-DD>

The surveys are the US Geological Survey's 3D Elevation Program point clouds, in the public domain. Their outlines are
listed in https://github.com/hobuinc/usgs-lidar (boundaries/resources.geojson). It writes public/maps/<id>/heights.json,
which scripts/acquire-city.mjs compiles into city.json. A height that the map states is never replaced.

A building's height is its main roof above the street: the 75th percentile of the points in its outline, minus the median
of the ground points around it. Against San Francisco's stated heights this is within 1.0 m for half of the buildings.
Left out: outlines with hardly any points, outlines with nothing standing on them (a station under the street), and
buildings that are newer than the survey or have far more floors than it saw.
"""
import io
import json
import math
import re
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import laspy
import numpy as np
import shapely

SERVER = "https://s3-us-west-2.amazonaws.com/usgs-lidar-public/"
MAPS = Path(__file__).resolve().parent.parent / "public/maps"
SPACING = 1.0  # map units between points; enough for a roof
WALL = 1.0  # metres: points this close to the outline can lie on the wall or the street
AROUND = 20.0  # metres around a building where its street lies
MIN_POINTS = 20
STANDING = 2.5  # metres
LEVEL = 3.2  # LEVEL_HEIGHT_M in src/maps/city-compiler.ts
GROUND, NOISE = 2, (7, 18)


def mercator(lon, lat):
    return lon * 20037508.342789244 / 180, math.log(math.tan((90 + lat) * math.pi / 360)) * 6378137


def fetch(path):
    for attempt in range(4):
        try:
            return urllib.request.urlopen(SERVER + path, timeout=60).read()
        except OSError:
            if attempt == 3:
                raise


def survey_points(survey, box):
    """Every point (x, y, z, class) in the box, from the Entwine tiles that touch it."""
    about = json.loads(fetch(f"{survey}/ept.json"))
    west, south = about["bounds"][:2]
    size = about["bounds"][3] - west
    deepest = max(0, math.ceil(math.log2(size / about["span"] / SPACING)))

    def wanted(key):
        depth, x, y, _ = map(int, key.split("-"))
        side = size / 2**depth
        return depth <= deepest and west + x * side < box[2] and west + (x + 1) * side > box[0] and south + y * side < box[3] and south + (y + 1) * side > box[1]

    def read(key):
        tile = laspy.read(io.BytesIO(fetch(f"{survey}/ept-data/{key}.laz")))
        points = np.c_[tile.x, tile.y, tile.z, tile.classification]
        return points[(points[:, 0] > box[0]) & (points[:, 0] < box[2]) & (points[:, 1] > box[1]) & (points[:, 1] < box[3])]

    tiles, pages = set(), ["0-0-0-0"]
    with ThreadPoolExecutor(16) as pool:
        while pages:
            found = [item for page in pool.map(lambda key: json.loads(fetch(f"{survey}/ept-hierarchy/{key}.json")), pages) for item in page.items() if wanted(item[0])]
            pages = [key for key, count in found if count == -1]
            tiles.update(key for key, count in found if count > 0)
        return np.concatenate(list(pool.map(read, sorted(tiles))))


def outline(element, ways, nodes):
    if element["type"] == "way":
        return shapely.Polygon([nodes[n] for n in element["nodes"]]).buffer(0)
    lines = {"outer": [], "inner": []}
    for member in element["members"]:
        if member["type"] == "way" and member["ref"] in ways and member["role"] in lines:
            lines[member["role"]].append(shapely.LineString([nodes[n] for n in ways[member["ref"]]["nodes"]]))
    outer, inner = (shapely.union_all(list(shapely.polygonize(lines[role]).geoms)) for role in ("outer", "inner"))
    return outer.difference(inner)


def main():
    city, survey, year, retrieved = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
    snapshot = json.loads((MAPS / city / "source.osm.json").read_text())
    elements, area = snapshot["elements"], snapshot["wreckterra"]["bbox"]
    stretch = 1 / math.cos(math.radians(snapshot["wreckterra"]["origin"]["lat"]))  # Web Mercator units in a metre
    margin = 2 * AROUND * stretch
    (west, south), (east, north) = mercator(area["west"], area["south"]), mercator(area["east"], area["north"])
    points = survey_points(survey, (west - margin, south - margin, east + margin, north + margin))
    points = points[~np.isin(points[:, 3], NOISE)]
    points = points[np.argsort(points[:, 0])]
    ground = points[points[:, 3] == GROUND]
    nodes = {e["id"]: mercator(e["lon"], e["lat"]) for e in elements if e["type"] == "node"}
    ways = {e["id"]: e for e in elements if e["type"] == "way"}

    def within(cloud, bounds, extra):
        first, last = np.searchsorted(cloud[:, 0], [bounds[0] - extra, bounds[2] + extra])
        part = cloud[first:last]
        return part[(part[:, 1] > bounds[1] - extra) & (part[:, 1] < bounds[3] + extra)]

    heights, left_out = {}, []
    for element in elements:
        tags = element.get("tags", {})
        if tags.get("building", "no") == "no" or re.match(r"\s*\d", tags.get("height", "")):
            continue
        shape = outline(element, ways, nodes)
        if shape.is_empty:
            continue
        inside = shape.buffer(-WALL * stretch)
        inside = shape if inside.is_empty else inside
        roof = within(points, shape.bounds, 0)
        roof = roof[shapely.contains_xy(inside, roof[:, 0], roof[:, 1])]
        street = within(ground, shape.bounds, AROUND * stretch)
        built = re.match(r"\d{4}", tags.get("start_date", ""))
        if len(roof) < MIN_POINTS or len(street) < MIN_POINTS or (built and int(built[0]) >= year):
            left_out.append(element["id"])
            continue
        middle, top = np.percentile(roof[:, 2], [50, 75]) - np.median(street[:, 2])
        levels = re.fullmatch(r"\s*(\d+(\.\d+)?)\s*", tags.get("building:levels", ""))
        if middle < STANDING or (levels and float(levels[1]) * LEVEL > 1.6 * top):
            left_out.append(element["id"])
            continue
        heights[str(element["id"])] = round(float(top), 1)
    receipt = {"url": f"{SERVER}{survey}/ept.json", "retrievedAt": retrieved, "note": f"US Geological Survey 3D Elevation Program, survey of {year}, public domain. Measured by scripts/measure-heights.py."}
    lines = ",\n".join(f'    "{key}": {value}' for key, value in sorted(heights.items(), key=lambda item: int(item[0])))
    (MAPS / city / "heights.json").write_text(f'{{\n  "source": {json.dumps(receipt)},\n  "heights": {{\n{lines}\n  }}\n}}\n')
    print(f"measured {len(heights)} buildings; left out {len(left_out)}: {left_out}")


main()
