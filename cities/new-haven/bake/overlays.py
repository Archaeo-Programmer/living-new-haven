"""Lines that have a place in New Haven but are not buildings or feeds, baked as switchable layers beside the tiles.
  overlays.py <G> <OUT>     downloads into <G>/overlays (once), writes <OUT>/o/meta.json and <OUT>/o/<id>.json.gz
The engine draws whatever is listed (web/src/live/overlays.ts).

  cycletrack   cycle tracks, physically separated from traffic      City of New Haven, Bike Routes and Trails Inventory
  bikelane     painted bike lanes, with or against the traffic      (the city's published layer; "no special restrictions",
  bikepath     mixed-use paths and greenways                         with the city's liability disclaimer)
  hiking       hiking trails
Only what the city records as existing is drawn. The inventory covers the city itself; for the neighbouring towns the
bike ways OpenStreetMap has are added, where the inventory has nothing within 40 m."""
import gzip, hashlib, json, os, sys, time, urllib.parse, urllib.request
import numpy as np, shapely
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', 'tools', 'bake'))
from geo import fwd

G, OUT = sys.argv[1], sys.argv[2]; SRC = f'{G}/overlays'; os.makedirs(SRC, exist_ok=True); os.makedirs(f'{OUT}/o', exist_ok=True)
URL = 'https://gis.newhavenct.gov/server/rest/services/Hosted/Bike_Routes_and_Trails_Inventory_View/FeatureServer/0/query'
log = lambda *a: print('overlays:', *a, flush=True)

def fetch():
    p = f'{SRC}/bike.json'
    if os.path.exists(p) and os.path.getsize(p): return json.load(open(p))
    rows, off = [], 0
    while True:
        q = urllib.parse.urlencode({'where': '1=1', 'outFields': 'facilitytype,status,name', 'outSR': 4326, 'orderByFields': 'objectid', 'resultOffset': off, 'resultRecordCount': 500, 'f': 'geojson'})
        with urllib.request.urlopen(urllib.request.Request(URL + '?' + q, headers={'User-Agent': 'open-data-client/1.0'}), timeout=120) as r: fs = json.loads(r.read()).get('features', [])
        rows += fs; off += len(fs)
        if len(fs) < 500: break
    json.dump(rows, open(p, 'w')); return rows

def lines(rows, kinds):
    out = []
    for f in rows:
        p, g = f['properties'], f.get('geometry')
        if not g or p.get('facilitytype') not in kinds or (p.get('status') or 'Existing') != 'Existing': continue
        for part in ([g['coordinates']] if g['type'] == 'LineString' else g['coordinates'] if g['type'] == 'MultiLineString' else []):
            c = np.array(part)[:, :2]
            if len(c) < 2: continue
            x, n = fwd(c[:, 0], c[:, 1]); s = shapely.linestrings(np.column_stack([x, n])).simplify(1.0)
            out.append([round(float(v), 1) for v in np.asarray(s.coords).ravel()])
    return out

LAYERS = []
def add(id, name, color, group, on, ln):
    if not ln: log('skipped, empty:', id); return
    body = gzip.compress(json.dumps({'lines': ln, 'points': []}, separators=(',', ':')).encode(), 9, mtime=0); open(f'{OUT}/o/{id}.json.gz', 'wb').write(body)
    LAYERS.append(dict(id=id, name=name, color=color, group=group, on=on, note='', ground=True)); log(id, len(ln), 'lines,', len(body) >> 10, 'kB')

rows = fetch(); log(len(rows), 'bike and trail lines; status:', sorted({str(f['properties'].get('status')) for f in rows}))

def osm_bike():
    """Bike ways OpenStreetMap has in the bounds, for the towns the city's inventory does not cover: read once from the extract
    the bake already downloaded. {'track': [...], 'lane': [...], 'path': [...]} as lists of [x, n, x, n, ...]."""
    p, pbf = f'{SRC}/osm_bike.json', f'{G}/osm/region.osm.pbf'
    if os.path.exists(p) and os.path.getsize(p): return json.load(open(p))
    if not os.path.exists(pbf): return {'track': [], 'lane': [], 'path': []}
    import osmium
    from geo import S, W, N, E
    out = {'track': [], 'lane': [], 'path': []}; side = ('cycleway', 'cycleway:left', 'cycleway:right', 'cycleway:both')
    for o in osmium.FileProcessor(pbf).with_locations().with_filter(osmium.filter.KeyFilter('highway')):
        if not o.is_way(): continue
        t = o.tags; hw = t.get('highway'); cw = {t.get(k) for k in side} - {None}
        if hw == 'cycleway' or (hw in ('path', 'footway') and t.get('bicycle') == 'designated'): kind = 'path'
        elif cw & {'track', 'separate'} and hw not in ('footway', 'path', 'service'): kind = 'track'
        elif cw & {'lane', 'opposite_lane'}: kind = 'lane'
        else: continue
        if t.get('access') in ('private', 'no') or hw in ('proposed', 'construction'): continue
        try: c = np.array([(n.lon, n.lat) for n in o.nodes if n.location.valid()])
        except Exception: continue
        if len(c) < 2 or not ((c[:, 0] > W) & (c[:, 0] < E) & (c[:, 1] > S) & (c[:, 1] < N)).any(): continue
        x, n = fwd(c[:, 0], c[:, 1]); out[kind].append([round(float(v), 1) for v in np.asarray(shapely.linestrings(np.column_stack([x, n])).simplify(1.0).coords).ravel()])
    json.dump(out, open(p, 'w')); return out

def beyond(ln, city):
    """Of OpenStreetMap's lines, those the city's own inventory does not already have: more than 40 m from all of it for most of their length."""
    if not ln: return []
    if not city: return ln
    tree = shapely.STRtree([shapely.LineString(np.array(s).reshape(-1, 2)) for s in city]); keep = []
    for s in ln:
        g = shapely.LineString(np.array(s).reshape(-1, 2)); pts = shapely.line_interpolate_point(g, np.linspace(0, g.length, max(2, int(g.length // 25) + 1)))
        far = sum(1 for q in pts if len(tree.query(q, predicate='dwithin', distance=40)) == 0)
        if far > 0.6 * len(pts): keep.append(s)
    return keep

OSM = osm_bike(); CT, BL, MP = lines(rows, {'One-Way Cycle Track', 'Two-Way Cycle Track'}), lines(rows, {'Bike Lane', 'Contra-Flow Bike Lane'}), lines(rows, {'Mixed-Use Path'})
ALL = CT + BL + MP; XT, XL, XP = beyond(OSM['track'], ALL), beyond(OSM['lane'], ALL), beyond(OSM['path'], ALL)
log('from OpenStreetMap, beyond the city inventory:', len(XT), 'cycle tracks,', len(XL), 'bike lanes,', len(XP), 'paths')
NOTE = "City of New Haven's inventory; neighbouring towns from OpenStreetMap"
add('cycletrack', 'Protected cycle tracks', '#19c37d', 'Streets', True, CT + XT)
add('bikelane', 'Bike lanes', '#4fc3ff', 'Streets', True, BL + XL)
add('bikepath', 'Shared paths & greenways', '#b6e36a', 'Streets', False, MP + XP)
add('hiking', 'Hiking trails', '#d9a066', 'Nature', False, lines(rows, {'Hiking Trail'}))
for l in LAYERS:
    if l['id'] != 'hiking': l['note'] = NOTE
H = hashlib.sha256()
for l in LAYERS: H.update(open(f"{OUT}/o/{l['id']}.json.gz", 'rb').read())
json.dump({'v': H.hexdigest()[:10], 'built': time.strftime('%Y-%m-%d'), 'overlays': LAYERS}, open(f'{OUT}/o/meta.json', 'w'), separators=(',', ':'))
