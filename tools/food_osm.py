"""Extract named food venues from a checksummed OpenStreetMap regional extract."""
import hashlib
from pathlib import Path

AMENITIES = {'restaurant', 'cafe', 'fast_food', 'food_court', 'ice_cream'}
RETIRED_AMENITIES = tuple(f'{prefix}:amenity' for prefix in
                          ('closed', 'disused', 'abandoned', 'demolished', 'was'))
EXTRACT = 'https://download.geofabrik.de/asia/malaysia-singapore-brunei-latest.osm.pbf'


def read_extract(path):
    import osmium
    from shapely import intersects_xy, prepare, wkb
    from shapely.validation import make_valid

    factory = osmium.geom.WKBFactory()
    keys = ('amenity', *RETIRED_AMENITIES, 'ISO3166-1')
    reader = osmium.FileProcessor(path).with_areas(osmium.filter.KeyFilter(*keys))
    reader.with_filter(osmium.filter.KeyFilter(*keys))
    boundary, candidates = None, []
    for obj in reader:
        tags = dict(obj.tags)
        if (obj.is_area() and not obj.from_way() and obj.orig_id() == 536780
                and tags.get('ISO3166-1') == 'SG'):
            boundary = make_valid(wkb.loads(factory.create_multipolygon(obj), hex=True))
        if not (tags.get('amenity') in AMENITIES or any(tags.get(k) in AMENITIES for k in RETIRED_AMENITIES)):
            continue
        if obj.is_node():
            kind, id_ = 'node', obj.id
            lon, lat = obj.lon, obj.lat
        elif obj.is_way():
            kind, id_ = 'way', obj.id
            coords = [(n.lon, n.lat) for n in obj.nodes if n.location.valid()]
            if len(coords) != len(obj.nodes) or not coords:
                continue
            xs, ys = zip(*coords)
            lon, lat = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
        elif obj.is_area() and not obj.from_way():
            kind, id_ = 'relation', obj.orig_id()
            west, south, east, north = wkb.loads(factory.create_multipolygon(obj), hex=True).bounds
            lon, lat = (west + east) / 2, (south + north) / 2
        else:
            continue
        if 103.5 <= lon <= 104.2 and 1.15 <= lat <= 1.5:
            candidates.append({'type': kind, 'id': id_, 'tags': tags, 'lon': lon, 'lat': lat})

    if boundary is None or boundary.is_empty:
        raise ValueError('OpenStreetMap extract is missing the Singapore boundary')
    prepare(boundary)
    elements = [e for e in candidates if intersects_xy(boundary, e['lon'], e['lat'])]
    return {'osm3s': {'timestamp_osm_base': reader.header.get('osmosis_replication_timestamp')},
            'elements': elements}


def verify_checksum(path, expected):
    with Path(path).open('rb') as source:
        actual = hashlib.file_digest(source, lambda: hashlib.md5(usedforsecurity=False)).hexdigest()
    if actual != expected:
        raise ValueError('OpenStreetMap extract checksum does not match the source')
