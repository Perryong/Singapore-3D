"""Run with tools/.venv/bin/python tools/food_data_test.py."""
from fetch_explore import dietary_properties

def record(tags):
    return {'type': 'node', 'id': 123, 'tags': tags}

assert dietary_properties(record({'diet:vegetarian': 'yes'})) == {}
assert dietary_properties(record({'name': 'Vegetarian options'})) == {}
assert dietary_properties(record({'diet:vegetarian': 'only'}))['diet'] == 'vegetarian'
vegan = dietary_properties(record({'diet:vegetarian': 'only', 'diet:vegan': 'only'}))
assert vegan['diet'] == 'vegan'
assert vegan['dietSource'] == 'https://www.openstreetmap.org/node/123'
print('Food dietary checks passed: full-venue tags, vegan precedence and provenance.')

from fetch_explore import merge_verified_venues
from rail_data import point

base = point('osm-node-123', 'Garden Café', [103.83, 1.31], category='cafe')
venue = point('osm-node-123', 'Garden Café', [103.83, 1.31], category='cafe',
              address='10 Garden Street', diet='vegan', verifiedAt='2026-09-26',
              dietSource='https://example.com/listings', hours='Su-Th 11:30-21:30')
merged = merge_verified_venues([base], [venue])
assert merged == [venue]
assert merge_verified_venues(merged, [venue]) == merged, 'Repeated refresh duplicates venues'
bad = {**venue, 'geometry': {'type': 'Point', 'coordinates': [0, 0]}}
try:
    merge_verified_venues([], [bad])
except ValueError:
    pass
else:
    raise AssertionError('Invalid venue coordinates accepted')
print('Verified venue merge checks passed')
