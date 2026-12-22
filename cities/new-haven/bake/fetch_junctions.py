"""Who has to stop at each junction, from the Connecticut DOT's roadway inventory (CTDOT; published "for informational
purposes only", with no named licence: check the terms before a public launch).

The inventory records every approach to every junction in the state: whether the traffic on it faces a signal, a stop
sign, a yield sign or nothing, and how many lanes it has. The bake's street graph for the simulated cars otherwise has
to guess that from the size of the streets and from the stop signs somebody happened to map.

Writes $G/misc/approaches.pkl: a list of (x0, y0, x1, y1, control, through lanes, left-turn lanes, right-turn lanes,
left-turn protection) in the city's own metres. Each is the last few metres of one street before one junction.
control: 1 uncontrolled, 2 stop sign, 3 yield sign, 4 signal. About 18,000 records in ten requests, under a minute.

usage: fetch_junctions.py <geo folder>
"""
import os, sys, json, time, pickle, urllib.request, urllib.parse
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', 'tools', 'bake'))
from geo import *

G = sys.argv[1]; os.makedirs(G + '/misc', exist_ok=True)
URL = 'https://services1.arcgis.com/FCaUeJ5SOVtImake/arcgis/rest/services/CTDOT_Roadway_Classification_and_Characteristic_Data/FeatureServer/34/query'
B = CITY['bounds']; t0 = time.time()

def ask(params, tries=5):
    data = urllib.parse.urlencode(params).encode()
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(URL, data=data, headers={'User-Agent': 'open-data-client/1.0'}), timeout=180) as r: d = json.loads(r.read())
            if 'error' not in d: return d
            err = d['error']
        except Exception as e: err = e
        time.sleep(2 + 3 * i)
    raise SystemExit(f'junctions: the state service would not answer: {err}')

out, off = [], 0
num = lambda v: int(v) if v not in (None, '') and str(v).lstrip('-').isdigit() else 0
while True:
    d = ask({'where': '1=1', 'geometry': f"{B['west']},{B['south']},{B['east']},{B['north']}", 'geometryType': 'esriGeometryEnvelope', 'inSR': 4326, 'spatialRel': 'esriSpatialRelIntersects',
             'outFields': 'INTA_APPR_TRAFF_CNTRL,INTA_NUM_THRU_LANES,INTA_NUM_ELT_LANES,INTA_NUM_ERT,INTA_APPR_LT_PROTECT', 'outSR': 4326, 'orderByFields': 'OBJECTID', 'resultOffset': off, 'resultRecordCount': 2000, 'f': 'geojson'})
    fs = d.get('features', [])
    for f in fs:
        g, p = f.get('geometry'), f['properties']
        if not g or g['type'] not in ('LineString', 'MultiLineString'): continue
        c = g['coordinates'] if g['type'] == 'LineString' else [q for part in g['coordinates'] for q in part]
        if len(c) < 2 or not num(p.get('INTA_APPR_TRAFF_CNTRL')): continue
        x, y = fwd([c[0][0], c[-1][0]], [c[0][1], c[-1][1]])
        out.append((float(x[0]), float(y[0]), float(x[1]), float(y[1]), num(p['INTA_APPR_TRAFF_CNTRL']), num(p.get('INTA_NUM_THRU_LANES')), num(p.get('INTA_NUM_ELT_LANES')), num(p.get('INTA_NUM_ERT')), num(p.get('INTA_APPR_LT_PROTECT'))))
    off += len(fs); print('junctions:', off, 'approaches read', f'{time.time() - t0:.0f} s', flush=True)
    if len(fs) < 2000 and not d.get('properties', {}).get('exceededTransferLimit') and not d.get('exceededTransferLimit'): break
    if not fs: break
pickle.dump(out, open(G + '/misc/approaches.pkl.part', 'wb'), protocol=5); os.replace(G + '/misc/approaches.pkl.part', G + '/misc/approaches.pkl')
kinds = {1: 'uncontrolled', 2: 'stop sign', 3: 'yield', 4: 'signal'}
print('junctions: saved', len(out), 'approaches:', {kinds.get(k, k): sum(1 for o in out if o[4] == k) for k in sorted({o[4] for o in out})})
