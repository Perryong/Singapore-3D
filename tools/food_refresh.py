"""Reconcile active food records and closure evidence by stable ID."""
import datetime
import html
import math
import re
from urllib.parse import urlparse

from food_osm import AMENITIES, RETIRED_AMENITIES
from rail_data import point

NEA_OPEN = {'Existing', 'Existing (new)', 'Existing (replacement)', 'Interim Centre'}
NEA_CLOSED = {'Permanently Closed', 'Ceased Operation', 'Demolished'}


def coordinates_valid(coords):
    return (isinstance(coords, list) and len(coords) >= 2
            and all(type(n) in (int, float) and math.isfinite(n) for n in coords[:2])
            and 103.5 <= coords[0] <= 104.2 and 1.15 <= coords[1] <= 1.5)


def food_index(features):
    indexed = {}
    for feature in features:
        p, geom = feature['properties'], feature['geometry']
        id_ = p['id']
        if (not isinstance(id_, str) or not id_ or id_ in indexed or not p['name'].strip()
                or geom['type'] != 'Point' or not coordinates_valid(geom['coordinates'])):
            raise ValueError('Invalid or duplicate food record: ' + str(id_))
        indexed[id_] = feature
    return indexed


def dietary_properties(element):
    tags = element.get('tags', {})
    diet = 'vegan' if tags.get('diet:vegan') == 'only' else 'vegetarian' if tags.get('diet:vegetarian') == 'only' else None
    if not diet:
        return {}
    return {'diet': diet, 'dietSource': f"https://www.openstreetmap.org/{element['type']}/{element['id']}", 'dietEvidence': 'OpenStreetMap dietary tag (community reported)'}


def merge_verified_venues(food, venues):
    merged = food_index(food)
    for id_, feature in food_index(venues).items():
        p = feature['properties']
        if (p.get('diet') not in ('vegetarian', 'vegan') or not p.get('address')
                or urlparse(p.get('dietSource', '')).scheme != 'https'):
            raise ValueError('Invalid verified vegetarian venue: ' + id_)
        datetime.date.fromisoformat(p['verifiedAt'])
        merged[id_] = {**feature, 'properties': {k: v for k, v in p.items() if k not in {'listingMatch', 'closureMatch'}}}
    return list(merged.values())


def source_records(hawkers, osm, previous, now):
    if hawkers['type'] != 'FeatureCollection' or osm.get('remark'):
        raise ValueError('Incomplete NEA or OpenStreetMap document')
    timestamp = datetime.datetime.fromisoformat(osm['osm3s']['timestamp_osm_base'])
    if not now - datetime.timedelta(days=7) <= timestamp <= now:
        raise ValueError('OpenStreetMap source timestamp is stale or in the future: ' + timestamp.isoformat())

    nea, osm_food, closed = [], [], {}
    nea_ids, osm_ids, food_courts = set(), set(), set()
    for feature in hawkers['features']:
        p, geom = feature['properties'], feature['geometry']
        if type(p['OBJECTID']) is not int or p['OBJECTID'] <= 0:
            raise ValueError('Invalid NEA stable ID')
        id_ = f"nea-{p['OBJECTID']}"
        if id_ in nea_ids:
            raise ValueError('Duplicate NEA ID: ' + id_)
        nea_ids.add(id_)
        status = p['STATUS']
        if status in NEA_CLOSED:
            closed[id_] = f'NEA status is {status} · {HAWKER_SOURCE}'
        if status not in NEA_OPEN:
            continue
        if geom['type'] != 'Point' or not coordinates_valid(geom['coordinates']):
            raise ValueError('Invalid NEA location: ' + id_)
        nea.append(point(id_, p['NAME'], geom['coordinates'], category='hawker',
                         address=p.get('ADDRESS_MYENV') or '',
                         stalls=p.get('NUMBER_OF_COOKED_FOOD_STALLS') or 0, source='NEA'))
    for element in osm['elements']:
        tags = element['tags']
        kind, raw_id = element['type'], element['id']
        if kind not in {'node', 'way', 'relation'} or type(raw_id) is not int or raw_id <= 0:
            raise ValueError('Invalid OpenStreetMap stable ID')
        id_ = f'osm-{kind}-{raw_id}'
        if id_ in osm_ids:
            raise ValueError('Duplicate OpenStreetMap ID: ' + id_)
        osm_ids.add(id_)
        amenity = tags.get('amenity')
        name = tags.get('name:en') or tags.get('name')
        if amenity not in AMENITIES:
            retired = next((key for key in RETIRED_AMENITIES if tags.get(key) in AMENITIES), None)
            if retired:
                closed[id_] = f'OpenStreetMap marks {retired}={tags[retired]} · https://www.openstreetmap.org/{kind}/{raw_id}'
            continue
        if not name:
            continue
        c = element.get('center', element)
        coords = [c['lon'], c['lat']]
        if not coordinates_valid(coords):
            raise ValueError('Invalid OpenStreetMap location: ' + id_)
        if amenity == 'food_court':
            food_courts.add(id_)
        address = ' '.join(filter(None, [tags.get('addr:housenumber'), tags.get('addr:street'), tags.get('addr:unit'), tags.get('addr:postcode')]))
        osm_food.append(point(id_, name, coords, category={'restaurant': 'restaurant', 'cafe': 'cafe'}.get(amenity, 'other'),
                              address=address, cuisine=tags.get('cuisine', '').replace(';', ', ').replace('_', ' '),
                              hours=tags.get('opening_hours', ''), source='OpenStreetMap', **dietary_properties(element)))

    for prefix, rows, floor in (('nea-', nea, 100), ('osm-', osm_food, 5000)):
        expected = {id_ for id_ in previous if id_.startswith(prefix)}
        observed = set(food_index(rows)) | closed.keys()
        if len(rows) < floor or len(expected & observed) < .8 * len(expected):
            raise ValueError(f'{prefix[:-1].upper()} source coverage fell below the safety threshold')
    centres = [f['geometry']['coordinates'] for f in nea]
    active = food_index(nea + osm_food)
    for id_ in food_courts - previous.keys():
        x, y = active[id_]['geometry']['coordinates']
        if any(math.hypot(x - a, y - b) < .0006 for a, b in centres):
            del active[id_]
    return active, closed


HAWKER_SOURCE = 'https://data.gov.sg/datasets/d_4a086da0a5553be1d89383cd90d07ecd/view'


def label(feature):
    return ' '.join(re.findall(r'\w+', feature['properties']['name'].casefold()))


def identity(feature):
    x, y = feature['geometry']['coordinates']
    return label(feature), round(x, 4), round(y, 4)


def operator_listing(feature, document):
    p = feature['properties']
    match = p['listingMatch']
    if not isinstance(match, str) or not match.strip():
        raise ValueError('Missing listing match for ' + p['id'])
    body = re.sub(r'<(script|style)\b[^>]*>.*?</\1\s*>', '', document, flags=re.I | re.S)
    body = re.sub(r'</(?:p|li|h[1-6]|tr|section|div)\s*>', '\n', body, flags=re.I)
    text = html.unescape(re.sub(r'<[^>]+>', ' ', body))
    blocks = [' '.join(block.split()).casefold() for block in text.splitlines()]

    names = [p.get('closureMatch', p['name'])]
    if not match.startswith('data-post-id='):
        names.append(match)
    names_pattern = '|'.join(re.escape(name.casefold()) for name in names)
    close = re.compile(r'(?:the )?(?:' + names_pattern + r')\s*[:–—-]?\s*(?:(?:is|has|now)\s+)?permanently closed\b')
    if any(close.match(block) for block in blocks):
        return f"Operator lists this outlet as permanently closed · {p['dietSource']}"
    if match.casefold() not in html.unescape(document).casefold() and not any(match.casefold() in block for block in blocks):
        return ''
    return None


def reconcile_food(previous, active, closed, curated, pages):
    old = food_index(previous)
    venues = food_index(curated['features'])
    retired = dict(curated.get('retired', {}))
    review = {}

    for id_, venue in venues.items():
        p = venue['properties']
        result = operator_listing(venue, pages[p['dietSource']])
        if result:
            name = label(venue)
            names = {id_: [name]}
            for alias, feature in (old | active).items():
                if identity(feature) == identity(venue):
                    names[alias] = [name]
            if id_ in active:
                mapped = label(active[id_])
                short, long = sorted([mapped, name], key=len)
                if mapped != name and long.startswith(short + ' '):
                    names[id_].append(mapped)
            retired[id_] = {'reason': result, 'names': names}
        elif result == '':
            review[id_] = f"{p['name']} · outlet absent from cited listing · {p['dietSource']}"

    for entry in retired.values():
        for id_, names in entry['names'].items():
            if id_ not in active or label(active[id_]) in names:
                closed[id_] = entry['reason']
    available = [venue for id_, venue in venues.items() if id_ not in retired]

    for id_, venue in venues.items():
        if id_ in closed and id_ not in retired:
            review[id_] = f"{venue['properties']['name']} · {closed.pop(id_)} · check cited operator"

    current = (old | active)
    for id_ in old.keys() - active.keys() - venues.keys() - closed.keys():
        review[id_] = old[id_]['properties']['name'] + ' · absent from current source'
    current = food_index(merge_verified_venues([f for id_, f in current.items() if id_ not in closed], available))

    result, seen = {}, {}
    ordered = sorted(current, key=lambda id_: (id_ not in venues, id_ not in old, id_))
    for id_ in ordered:
        key = identity(current[id_])
        if key in seen:
            if id_ in old:
                closed[id_] = f'Duplicate of {seen[key]}'
                review.pop(id_, None)
            continue
        result[id_] = current[id_]
        seen[key] = id_

    def name(feature):
        return feature['properties']['name']

    changes = {
        'Added': {id_: name(result[id_]) for id_ in result.keys() - old.keys()},
        'Changed': {id_: name(result[id_]) for id_ in result.keys() & old.keys() if result[id_] != old[id_]},
        'Removed': {id_: f'{name(old[id_])} · {closed[id_]}' for id_ in old.keys() - result.keys()},
        'Needs review': review,
    }
    trimmed = {**curated, 'features': available}
    if retired:
        trimmed['retired'] = retired
    return [result[id_] for id_ in sorted(result)], trimmed, changes
