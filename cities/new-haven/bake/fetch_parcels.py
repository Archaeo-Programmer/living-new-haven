"""Year built and use for each lot, from Connecticut's statewide parcel and assessor layer (CT GIS Office, 2025; CC0).

The bake picks a building's wall material by rule. With this file it can lean on two facts the assessors record for the
lot a building stands on: the year it was built and what it is used for. A 1910 apartment block then reads as brick and
a 1990 office as glass and concrete. This is an inference, not a survey: the state's layer has no wall-material field.

Only the outline, the year and a use class are kept. Owner names, addresses and values are never requested.

Writes $G/misc/parcels.pkl: {'wkb': [...], 'year': int16[], 'use': uint8[]}, outlines in the city's own metres.
About 145,000 lots in 75 requests, 65 MB read once and 20 MB kept.

usage: fetch_parcels.py <geo folder>
"""
import os, sys, json, re, time, pickle, urllib.request, urllib.parse
import numpy as np, shapely
from shapely.geometry import shape
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', 'tools', 'bake'))
from geo import *

G = sys.argv[1]; os.makedirs(G + '/misc', exist_ok=True)
URL = 'https://services3.arcgis.com/3FL1kr7L4LvwA2Kb/arcgis/rest/services/Connecticut_CAMA_and_Parcel_Layer_2025/FeatureServer/0/query'
B = CITY['bounds']; PAGE = 2000; t0 = time.time()
def log(*a): print('parcels:', *a, f'{time.time() - t0:.0f} s', flush=True)

# use classes: 1 house (one to three families), 2 flats, 3 shops and offices, 4 industry, 5 public and institutional, 0 unknown
def use_of(s):
    s = (s or '').upper()
    if re.search(r'\bVAC|VACANT|UNBLD|PARK LOT|\bLAND\b', s): return 0
    if re.search(r'\bIND|WHSE|WAREH|FACTORY|MFG|MANUF|UTILIT', s): return 4
    if re.search(r'\bAPT|APART|CONDO|MULTI|4-UNIT|ROOMING|DORM', s): return 2
    if re.search(r'COMM|STORE|SHOP|OFFICE|RETAIL|MIXED|REST|HOTEL|MOTEL|BANK|SHOPPING|AUTO|GAS|THEAT', s): return 3
    if re.search(r'MUNIC|\bCITY\b|STATE|EXEMPT|CHURCH|RELIG|SCHOOL|COLLEGE|UNIV|HOSP|CHARIT|FEDERAL|\bEDUC|LIBRARY', s): return 5
    if re.search(r'FAM|\bRES|SFR|MOBILE|DWELL|IN-LAW|HSES|OCN FT|WATER', s): return 1
    return 0

def page(off):
    q = urllib.parse.urlencode({'where': '1=1', 'geometry': f"{B['west']},{B['south']},{B['east']},{B['north']}", 'geometryType': 'esriGeometryEnvelope', 'inSR': 4326,
        'spatialRel': 'esriSpatialRelIntersects', 'outFields': 'AYB,State_Use_Description', 'outSR': 4326, 'maxAllowableOffset': 0.00001, 'geometryPrecision': 6,
        'orderByFields': 'OBJECTID', 'resultOffset': off, 'resultRecordCount': PAGE, 'f': 'geojson'})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(urllib.request.Request(URL + '?' + q, headers={'User-Agent': 'open-data-client/1.0'}), timeout=120) as r: d = json.load(r)
            if 'features' not in d: raise RuntimeError(str(d)[:200])
            return d
        except Exception as e:
            if attempt == 3: raise
            log('retrying after', type(e).__name__); time.sleep(5 * (attempt + 1))

geoms, years, uses, off = [], [], [], 0
while True:
    d = page(off); F = d['features']
    for f in F:
        if not f.get('geometry'): continue
        p = f.get('properties') or {}; y = p.get('AYB')
        try: g = shape(f['geometry'])
        except Exception: continue
        geoms.append(g); years.append(int(y) if y and 1600 < y < 2100 else 0); uses.append(use_of(p.get('State_Use_Description')))
    off += len(F)
    if off % 20000 < PAGE: log(off, 'lots read')
    if len(F) < PAGE and not (d.get('properties') or {}).get('exceededTransferLimit'): break
    if not F: break
    time.sleep(0.3)

ga = shapely.transform(np.array(geoms, dtype=object), lambda c: np.column_stack(fwd(c[:, 0], c[:, 1])))
ga = shapely.make_valid(ga); ok = ~shapely.is_empty(ga)
years = np.array(years, 'i2')[ok]; uses = np.array(uses, 'u1')[ok]; ga = ga[ok]
with open(G + '/misc/parcels.pkl.part', 'wb') as f: pickle.dump({'wkb': list(shapely.to_wkb(ga)), 'year': years, 'use': uses}, f, protocol=4)
os.replace(G + '/misc/parcels.pkl.part', G + '/misc/parcels.pkl')
log(f'{len(ga)} lots kept, {int((years > 0).sum())} with a year built, {int((uses > 0).sum())} with a use; saved misc/parcels.pkl')
