"""Lines that have a place in New Haven but are not buildings or feeds, baked as switchable layers beside the tiles.
  overlays.py <G> <OUT>     downloads into <G>/overlays (once), writes <OUT>/o/meta.json and <OUT>/o/<id>.json.gz
The engine draws whatever is listed (web/src/live/overlays.ts).

  cycletrack   cycle tracks, physically separated from traffic      City of New Haven, Bike Routes and Trails Inventory
  bikelane     painted bike lanes, with or against the traffic      (the city's published layer; "no special restrictions",
  bikepath     mixed-use paths and greenways                         with the city's liability disclaimer)
  hiking       hiking trails
Only what the city records as existing is drawn. The inventory covers the city itself, not the neighbouring towns."""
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
    LAYERS.append(dict(id=id, name=name, color=color, group=group, on=on, note='')); log(id, len(ln), 'lines,', len(body) >> 10, 'kB')

rows = fetch(); log(len(rows), 'bike and trail lines; status:', sorted({str(f['properties'].get('status')) for f in rows}))
add('cycletrack', 'Protected cycle tracks', '#19c37d', 'Streets', True, lines(rows, {'One-Way Cycle Track', 'Two-Way Cycle Track'}))
add('bikelane', 'Bike lanes', '#4fc3ff', 'Streets', True, lines(rows, {'Bike Lane', 'Contra-Flow Bike Lane'}))
add('bikepath', 'Shared paths & greenways', '#b6e36a', 'Streets', False, lines(rows, {'Mixed-Use Path'}))
add('hiking', 'Hiking trails', '#d9a066', 'Nature', False, lines(rows, {'Hiking Trail'}))
H = hashlib.sha256()
for l in LAYERS: H.update(open(f"{OUT}/o/{l['id']}.json.gz", 'rb').read())
json.dump({'v': H.hexdigest()[:10], 'built': time.strftime('%Y-%m-%d'), 'overlays': LAYERS}, open(f'{OUT}/o/meta.json', 'w'), separators=(',', ':'))
