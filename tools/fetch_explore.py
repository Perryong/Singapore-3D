#!/usr/bin/env python3
"""Refresh checked-in explorer snapshots with Python and curl.

Use --food-only or --rail-only to refresh one source group.
Use --cached DIR to reuse downloaded NEA, OpenStreetMap and LTA inputs.
"""
import argparse
import datetime
import html
import json
import os
from pathlib import Path
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor

from food_osm import EXTRACT, read_extract, verify_checksum
from food_refresh import (HAWKER_SOURCE, coordinates_valid, dietary_properties, food_index,
                          merge_verified_venues, reconcile_food, source_records)
from rail_data import fetch_rail, LTA_PAGE, LTA_FILES, ROUTES

ROOT = Path(__file__).resolve().parents[1]
HAWKERS = 'https://api-open.data.gov.sg/v1/public/api/datasets/d_4a086da0a5553be1d89383cd90d07ecd/poll-download'
CURL = ['curl', '-sSL', '--retry', '2', '--retry-connrefused', '--max-time', '120']


def fetch(url, *args):
    return subprocess.check_output([*CURL, '-f', *args, url])


def fetch_listing(url):
    content = subprocess.check_output([*CURL, '--write-out', '\n%{http_code}', url])
    document, _, status = content.rpartition(b'\n')
    if status in (b'404', b'410'):
        return ''
    if status != b'200' or b'</html>' not in document.lower():
        raise ValueError(f'Incomplete operator listing (HTTP {status.decode()}) at {url}')
    return document.decode('utf-8', errors='replace')


def read_json(path):
    return json.loads(path.read_text())


def read_food_inputs(cached):
    if cached:
        hawkers, osm = [read_json(cached / name) for name in ('sg-hawkers.json', 'sg-food-osm.json')]
        return hawkers, osm
    hawkers = json.loads(fetch(json.loads(fetch(HAWKERS))['data']['url']))
    with tempfile.TemporaryDirectory(prefix='sg-osm-') as temporary:
        path = Path(temporary) / 'food.osm.pbf'
        checksum = fetch(EXTRACT + '.md5').decode().split()[0]
        fetch(EXTRACT, '-o', str(path))
        verify_checksum(path, checksum)
        return hawkers, read_extract(path)


def build_food(output, cached):
    previous = read_json(output / 'food.geojson')['features']
    curated = read_json(output / 'vegetarian-venues.geojson')
    hawkers, osm = read_food_inputs(cached)
    now = datetime.datetime.now(datetime.timezone.utc)
    active, closed = source_records(hawkers, osm, food_index(previous), now)
    urls = sorted({venue['properties']['dietSource'] for venue in curated['features']})
    with ThreadPoolExecutor(max_workers=4) as pool:
        pages = dict(zip(urls, pool.map(fetch_listing, urls)))
    food, updated_curated, changes = reconcile_food(previous, active, closed, curated, pages)
    updates = {'food.geojson': collection(food)}
    if updated_curated != curated:
        updates['vegetarian-venues.geojson'] = updated_curated
    dates = {'fetched': datetime.datetime.now(datetime.timezone.utc).isoformat(), 'osmTimestamp': osm['osm3s']['timestamp_osm_base']}
    return updates, dates, changes


def collection(features):
    return {'type': 'FeatureCollection', 'features': features}


def write_snapshots(output, files):
    with tempfile.TemporaryDirectory(dir=output) as temporary:
        stage = Path(temporary)
        for name, data in files.items():
            options = {'indent': 2} if name in {'metadata.json', 'vegetarian-venues.geojson'} else {'separators': (',', ':')}
            (stage / name).write_text(json.dumps(data, ensure_ascii=False, **options) + '\n')
        for name in files:
            (stage / name).replace(output / name)


def refresh_food(output, cached=None):
    updates, dates, changes = build_food(output, cached)
    metadata = read_json(output / 'metadata.json')
    metadata.update(dates)
    metadata['counts']['food'] = len(updates['food.geojson']['features'])
    metadata['sources']['foodExtract'] = EXTRACT
    write_snapshots(output, {**updates, 'metadata.json': metadata})
    return changes


def refresh_rail(output, cached, rail_only):
    previous = read_json(output / 'stations.geojson')['features']
    with tempfile.TemporaryDirectory(prefix='sg-rail-') as temporary:
        stations, exits, lines = fetch_rail(cached or temporary, cached=bool(cached), previous=previous)
    if len(stations) <= 100 or len(exits) <= 300 or len(lines) != 6:
        raise ValueError('Incomplete rail snapshot')
    datasets = {'stations': stations, 'exits': exits, 'lines': lines}
    for features in datasets.values():
        if len({f['properties']['id'] for f in features}) != len(features):
            raise ValueError('Duplicate rail IDs')
        for f in features:
            g = f['geometry']
            coords = [g['coordinates']] if g['type'] == 'Point' else g['coordinates'] if g['type'] == 'LineString' else [c for line in g['coordinates'] for c in line]
            if not coords or not f['properties']['name'].strip() or not all(coordinates_valid(c) for c in coords):
                raise ValueError('Invalid rail geometry or name')
    metadata = read_json(output / 'metadata.json')
    changes = None
    updates = {name + '.geojson': collection(features) for name, features in datasets.items()}
    if not rail_only:
        food, dates, changes = build_food(output, cached)
        updates.update(food)
        metadata.update(dates)
        datasets['food'] = food['food.geojson']['features']
        metadata['sources']['foodExtract'] = EXTRACT
    metadata['counts'].update({k: len(v) for k, v in datasets.items()})
    metadata.update(railFetched=datetime.datetime.now(datetime.timezone.utc).isoformat(),
        railInputs={'lta': LTA_FILES, 'osmRelations': ROUTES, 'ltaStationEdition': 'March 2026', 'ltaCodeEdition': 'January 2025', 'ltaExitEdition': 'July 2026'})
    metadata['sources'].update(hawkers=HAWKER_SOURCE, stations=LTA_PAGE, exits=LTA_PAGE)
    write_snapshots(output, {**updates, 'metadata.json': metadata})
    return changes


def report(markdown):
    print(markdown)
    if summary := os.environ.get('GITHUB_STEP_SUMMARY'):
        with Path(summary).open('a') as stream:
            stream.write(markdown + '\n')


def report_changes(changes):
    def text(value):
        return html.escape(' '.join(value.split())).replace('[', '&#91;').replace(']', '&#93;')
    counts = ' · '.join(f'{label} {len(entries)}' for label, entries in changes.items())
    sections = [f'## Food scan\n\n{counts}\n']
    for label, entries in changes.items():
        if entries:
            rows = '\n'.join(f'- `{id_}` {text(entries[id_])}' for id_ in sorted(entries))
            sections.append(f'<details><summary>{label}</summary>\n\n{rows}\n\n</details>\n')
    report('\n'.join(sections))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cached', type=Path)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--rail-only', action='store_true')
    modes.add_argument('--food-only', action='store_true')
    args = parser.parse_args()
    output = ROOT / 'data/explore'
    try:
        changes = (refresh_food(output, args.cached) if args.food_only
                   else refresh_rail(output, args.cached, args.rail_only))
    except Exception as error:
        if not args.rail_only:
            report(f'## Food scan stopped\n\n{html.escape(str(error))}\n\nThe scan did not publish a directory.')
        raise
    if changes is not None:
        report_changes(changes)


if __name__ == '__main__':
    main()
