"""Regressions for the weekend food directory refresh."""
import datetime
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fetch_explore import refresh_food
from food_refresh import reconcile_food, source_records
from rail_data import point


def place(id_, name, **props):
    return point(id_, name, [103.8, 1.3], category='restaurant', **props)


class FoodRefreshTest(unittest.TestCase):
    def test_opening_and_confirmed_closures(self):
        source = 'https://example.com/outlets'
        outlet = place('osm-node-1', 'Closed Garden', address='1 Garden Street',
                       diet='vegan', dietSource=source, verifiedAt='2026-11-01',
                       listingMatch='Closed Garden')
        ambiguous = place('osm-node-2', 'Missing Garden')
        renamed = place('osm-node-3', 'Old Garden')
        nea = place('nea-4', 'Closed Hawker Centre')
        active = {'osm-node-1': place('osm-node-1', 'Closed Garden'),
                  'osm-node-3': place('osm-node-3', 'Renamed Garden'),
                  'osm-node-5': place('osm-node-5', 'New Garden')}
        food, curated, changes = reconcile_food(
            [outlet, ambiguous, renamed, nea], active, {'nea-4': 'NEA reports permanently closed'},
            {'type': 'FeatureCollection', 'features': [outlet]},
            {source: '<html><p>Closed Garden is permanently closed.</p></html>'},
        )
        self.assertEqual({f['properties']['id']: f['properties']['name'] for f in food},
                         {'osm-node-2': 'Missing Garden', 'osm-node-3': 'Renamed Garden',
                          'osm-node-5': 'New Garden'})
        self.assertEqual(curated['features'], [])
        self.assertIn('osm-node-1', curated['retired'])
        food_again, _, _ = reconcile_food(food, active, {}, curated, {})
        self.assertEqual(food, food_again)
        active['osm-node-1'] = place('osm-node-1', 'New business at the same node')
        food_reopened, _, _ = reconcile_food(food, active, {}, curated, {})
        self.assertIn('New business at the same node', [f['properties']['name'] for f in food_reopened])
        self.assertEqual({k: set(v) for k, v in changes.items()},
                         {'Added': {'osm-node-5'}, 'Changed': {'osm-node-3'},
                          'Removed': {'osm-node-1', 'nea-4'}, 'Needs review': {'osm-node-2'}})

    def test_operator_directory_disappearance_is_ambiguous(self):
        source = 'https://example.com/outlets'
        outlet = place('verified-outlet', 'Garden', address='1 Garden Street',
                       diet='vegan', dietSource=source, verifiedAt='2026-11-01',
                       listingMatch='Garden #01-11')
        food, curated, changes = reconcile_food(
            [outlet], {}, {}, {'type': 'FeatureCollection', 'features': [outlet]},
            {source: '<html><p>The café will be closed tomorrow.</p></html>'},
        )
        self.assertEqual([f['properties']['id'] for f in food], ['verified-outlet'])
        self.assertEqual(curated['features'], [outlet])
        self.assertIn('verified-outlet', changes['Needs review'])

    def test_closure_applies_to_one_outlet_only(self):
        source = 'https://example.com/outlets'
        outlets = [
            place('verified-02-13', 'Garden Café #02-13', address='1 Garden Street #02-13',
                  diet='vegan', dietSource=source, verifiedAt='2026-11-01',
                  listingMatch='Garden Café (#02-09/13)', closureMatch='Garden Café (#02-13)'),
            place('verified-02-09', 'Garden Café #02-09', address='1 Garden Street #02-09',
                  diet='vegan', dietSource=source, verifiedAt='2026-11-01',
                  listingMatch='Garden Café (#02-09/13)', closureMatch='Garden Café (#02-09)'),
        ]
        food, _, changes = reconcile_food(
            outlets, {}, {}, {'type': 'FeatureCollection', 'features': outlets},
            {source: '<html><p>Garden Café (#02-13) is permanently closed.</p></html>'},
        )
        self.assertEqual([f['properties']['id'] for f in food], ['verified-02-09'])
        self.assertEqual(set(changes['Removed']), {'verified-02-13'})

    def test_only_food_lifecycle_tags_retire_a_venue(self):
        now = datetime.datetime.now(datetime.timezone.utc)
        hawkers = {'type': 'FeatureCollection', 'features': [
            {'type': 'Feature', 'properties': {'OBJECTID': n, 'NAME': f'Hawker centre {n}', 'STATUS': 'Existing'},
             'geometry': {'type': 'Point', 'coordinates': [103.8, 1.3]}}
            for n in range(1, 101)
        ]}
        osm = {'osm3s': {'timestamp_osm_base': now.isoformat()}, 'elements': [
            {'type': 'node', 'id': n, 'lat': 1.3, 'lon': 103.8,
             'tags': {'amenity': 'restaurant', 'name': f'Restaurant {n}', 'disused:shop': 'convenience'}}
            for n in range(1, 5001)
        ]}
        osm['elements'].append({'type': 'node', 'id': 5001, 'tags': {'disused:amenity': 'restaurant'}})
        active, closed = source_records(hawkers, osm, {}, now)
        self.assertIn('osm-node-1', active)
        self.assertEqual(set(closed), {'osm-node-5001'})
        osm['elements'].pop()
        osm['elements'].pop()
        with self.assertRaises(ValueError):
            source_records(hawkers, osm, {}, now)

    def test_failed_fetch_keeps_snapshot_bytes(self):
        before = Path('data/explore')
        filenames = ('food.geojson', 'metadata.json', 'vegetarian-venues.geojson')
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary)
            for name in filenames:
                (output / name).write_bytes((before / name).read_bytes())
            with patch('fetch_explore.fetch', side_effect=subprocess.TimeoutExpired('curl', 120)):
                with self.assertRaises(subprocess.TimeoutExpired):
                    refresh_food(output)
            for name in filenames:
                self.assertEqual((output / name).read_bytes(), (before / name).read_bytes())


if __name__ == '__main__':
    unittest.main()
