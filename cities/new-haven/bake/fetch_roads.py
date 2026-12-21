"""The real outline of every road surface, from Connecticut's 2023 impervious surface layer (CT GIS Office; CC0).

The state had every paved surface traced from its spring 2023 aerial photographs: roads with their true kerb lines,
rounded corners, turning lanes and traffic islands, and bridges as shapes of their own. The bake draws roads by rule,
as strips of a width guessed from the class of the street; with this file it lays the real road surface down first and
fits each strip to it, so a street is as wide as it really is and a junction has the shape it really has.

Only the 'road' and 'bridge' shapes are kept (no buildings, drives or car parks).

Writes $G/misc/roadsurf.pkl: {'road': [wkb], 'bridge': [wkb], 'kerb': [wkb]}, in the city's own metres. The road shapes
are cut into pieces no more than 250 m across, so a tile only handles what is near it; 'kerb' holds their outlines as
short lines, uncut, for measuring how far a street's middle is from its kerb.
About 1,000 shapes in 250 requests, a few minutes.

usage: fetch_roads.py <geo folder>
"""
import os, sys, json, time, pickle, urllib.request, urllib.parse
import numpy as np, shapely
from shapely.geometry import shape, box
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', 'tools', 'bake'))
from geo import *

G = sys.argv[1]; os.makedirs(G + '/misc', exist_ok=True)
URL = 'https://services3.arcgis.com/3FL1kr7L4LvwA2Kb/arcgis/rest/services/Impervious_Surface_Land_Connecticut_2023/FeatureServer/1/query'
B = CITY['bounds']; t0 = time.time()
def log(*a): print('roads:', *a, f'{time.time() - t0:.0f} s', flush=True)

def ask(params, tries=5):
    data = urllib.parse.urlencode(params).encode()
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(URL, data=data, headers={'User-Agent': 'open-data-client/1.0'}), timeout=180) as r: d = json.loads(r.read())
            if 'error' not in d: return d
            err = d['error']
        except Exception as e: err = e
        time.sleep(2 + 3 * i)
    raise SystemExit(f'roads: the state service would not answer: {err}')

# which shapes touch the city: asked square by square, since one question for the whole frame is refused
ids = {'road': set(), 'bridge': set()}; N = 4
for kind in ids:
    for i in range(N):
        for j in range(N):
            w = B['west'] + (B['east'] - B['west']) * i / N; e = B['west'] + (B['east'] - B['west']) * (i + 1) / N; s = B['south'] + (B['north'] - B['south']) * j / N; n = B['south'] + (B['north'] - B['south']) * (j + 1) / N
            d = ask({'where': f"CateTitle='{kind}'", 'geometry': f'{w},{s},{e},{n}', 'geometryType': 'esriGeometryEnvelope', 'inSR': 4326, 'spatialRel': 'esriSpatialRelIntersects', 'returnIdsOnly': 'true', 'f': 'json'})
            ids[kind].update(d.get('objectIds') or [])
    log(len(ids[kind]), kind, 'shapes to fetch')

def fetch(kind):
    out = []; todo = sorted(ids[kind]); step = 4
    while todo:
        part, todo = todo[:step], todo[step:]
        d = ask({'objectIds': ','.join(map(str, part)), 'outFields': 'OBJECTID', 'outSR': 4326, 'geometryPrecision': 7, 'f': 'geojson'})
        got = d.get('features') or []
        if len(got) < len(part) and len(part) > 1: todo = part + todo; step = 1; continue  # too much for one answer: one at a time
        for f in got:
            if not f.get('geometry'): continue
            g = to_local(shape(f['geometry']))
            if not g.is_empty: out.append(g)
        if len(out) % 100 < step: log(kind, len(out), 'of', len(ids[kind]))
    return out

def mend(g):
    """A shape that touches itself, mended ring by ring; buffer(0) would fill the blocks inside a ring of streets."""
    if g.is_valid: return g
    return shapely.union_all([p for p in shapely.get_parts(shapely.make_valid(g)) if p.geom_type in ('Polygon', 'MultiPolygon')])
def cut(g, size=250.0):
    """A shape cut into pieces no more than `size` across, by halving its box."""
    x0, y0, x1, y1 = g.bounds
    if max(x1 - x0, y1 - y0) <= size: return [p for p in shapely.get_parts(g) if p.geom_type == 'Polygon' and p.area > 0.5]
    a, b = (box(x0, y0, (x0 + x1) / 2, y1), box((x0 + x1) / 2, y0, x1, y1)) if x1 - x0 >= y1 - y0 else (box(x0, y0, x1, (y0 + y1) / 2), box(x0, (y0 + y1) / 2, x1, y1))
    return [p for h in (a, b) for q in [shapely.intersection(g, h)] if not q.is_empty for p in cut(q, size)]

frame = box(X0 - 100, N0 - 100, X1 + 100, N1 + 100); res = {}
for kind in ('road', 'bridge'):
    raw = G + f'/misc/roadsurf_{kind}_raw.pkl'  # as fetched, kept so the shapes can be worked again without asking twice
    if not os.path.exists(raw): pickle.dump([shapely.to_wkb(g) for g in fetch(kind)], open(raw + '.part', 'wb')); os.replace(raw + '.part', raw)
    gs = [q for q in (shapely.intersection(mend(g), frame) for g in shapely.from_wkb(pickle.load(open(raw, 'rb')))) if not q.is_empty]
    if kind == 'road':
        kerb = []
        for g in gs:
            for p in shapely.get_parts(g):
                if p.geom_type != 'Polygon': continue
                for r in [p.exterior] + list(p.interiors):
                    c = np.asarray(r.coords)[:, :2]
                    for i in range(0, len(c) - 1, 15): kerb.append(shapely.linestrings(c[i:i + 16]))
        res['kerb'] = [shapely.to_wkb(k) for k in kerb]; log(len(kerb), 'lengths of kerb')
        gs = [p for g in gs for p in cut(g)]
    res[kind] = [shapely.to_wkb(g) for g in gs]; log(len(gs), kind, 'pieces,', round(sum(g.area for g in gs) / 1e6, 2), 'km2')
pickle.dump(res, open(G + '/misc/roadsurf.pkl.part', 'wb')); os.replace(G + '/misc/roadsurf.pkl.part', G + '/misc/roadsurf.pkl')
log('saved misc/roadsurf.pkl,', round(os.path.getsize(G + '/misc/roadsurf.pkl') / 1e6), 'MB')
