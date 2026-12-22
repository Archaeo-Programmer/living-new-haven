"""What is known about each building, for the card that opens when one is picked: year built, use, floor area, and an
ESTIMATE of the energy it uses. Nothing here is metered. The method is written up in cities/new-haven/ENERGY.md.
  records.py <G> <OUT>      reads the baked building tiles in <OUT>/b, writes <OUT>/r/meta.json and <OUT>/r/<tx>_<ty>.json.gz

Sources
  year built, use class    Connecticut parcel layer (CC0), already fetched for the bake: <G>/misc/parcels.pkl
  floor area               Model America v1, Oak Ridge National Laboratory (CC BY 4.0), doi:10.15485/2283980: the Connecticut
                           table, 314 MB, downloaded once into <G>/energy (or copied from data/raw/CT.csv if it is there)
  energy per square foot   homes: US EIA, 2020 Residential Energy Consumption Survey, table CE1.2 (Northeast), by year built
                           other buildings: ENERGY STAR Portfolio Manager, US national median site EUI by property type (August 2024)
"""
import csv, glob, gzip, hashlib, json, os, pickle, shutil, struct, sys, time, urllib.request
import numpy as np, shapely
from scipy.spatial import cKDTree
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', 'tools', 'bake'))
from geo import fwd, TILE, X0, N0, X1, N1

G, OUT = sys.argv[1], sys.argv[2]; t0 = time.time()
log = lambda *a: print('records:', *a, f'{time.time() - t0:.0f} s', flush=True)

# ---- site energy use, thousand Btu per square foot a year
HOME_BY_YEAR = [(1950, 54.6), (1960, 53.8), (1970, 51.1), (1980, 48.5), (1990, 43.5), (2000, 42.2), (2010, 40.3), (2016, 34.5), (9999, 33.7)]   # RECS 2020 CE1.2: built before the year given
HOME_ANY = 48.8                                # RECS 2020 CE1.2, all Northeast homes: used when the year built is unknown
FLATS = 59.6                                   # ENERGY STAR: Multifamily Housing
SHOPS_OFFICES = round((52.9 + 51.4) / 2, 1)    # ENERGY STAR: Office 52.9, Retail Store 51.4; the parcel class does not tell them apart
PUBLIC = round((48.5 + 84.3 + 30.5 + 71.6 + 63.5 + 56.1) / 6, 1)   # ENERGY STAR: K-12 school, college, worship, library, fire/police station, meeting hall; plain average
USE = {1: 'House, one to three families', 2: 'Flats', 3: 'Shops and offices', 4: 'Industry', 5: 'Public or institutional'}
def eui(use, year):
    if use == 1: return next(v for y, v in HOME_BY_YEAR if year < y) if year > 0 else HOME_ANY
    return {2: FLATS, 3: SHOPS_OFFICES, 5: PUBLIC}.get(use)     # industry: no published figure, so no estimate

# ---- buildings, from the tiles as baked: rows of [x0, n0, x1, n1, base, top, name], quarter metres from the tile's middle
def info(path):
    b = gzip.open(path).read(); assert b[:4] == b'LBT2', path
    n = struct.unpack_from('<I', b, 4)[0]; o, c, t, w = json.loads(b[8:8 + n])['s']['info']; rows = c // w; raw = np.frombuffer(b, 'u1', rows * w * 2, 8 + n + o).reshape(w, 2, rows)
    z = raw[:, 0].astype('i4') | (raw[:, 1].astype('i4') << 8); d = (z >> 1) ^ -(z & 1)
    return np.cumsum(d, axis=1).astype('i2').T
TILES = {}
for f in sorted(glob.glob(f'{OUT}/b/*.bin.gz')):
    tx, ty = map(int, os.path.basename(f)[:-7].split('_')); I = info(f)
    if len(I): TILES[tx, ty] = np.column_stack([tx * TILE + TILE / 2 + (I[:, 0].astype('f8') + I[:, 2]) / 8, ty * TILE + TILE / 2 + (I[:, 1].astype('f8') + I[:, 3]) / 8])
log('buildings', sum(len(v) for v in TILES.values()), 'in', len(TILES), 'tiles')

# ---- lots: year built and use
P = pickle.load(open(f'{G}/misc/parcels.pkl', 'rb')); PG = shapely.from_wkb(P['wkb']); PT = shapely.STRtree(PG); PY, PU = P['year'], P['use']

# ---- floor area: Model America's building nearest each of ours, within 12 m
os.makedirs(f'{G}/energy', exist_ok=True); npz = f'{G}/energy/ma.npz'
if not os.path.exists(npz):
    src = f'{G}/energy/CT.csv'; local = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', 'data', 'raw', 'CT.csv')
    if not os.path.exists(src):
        if os.path.exists(local): shutil.copy(local, src)
        else:
            log('downloading the Model America table for Connecticut, 314 MB, once')
            with urllib.request.urlopen(urllib.request.Request('https://tier2.ess-dive.lbl.gov/doi-10-15485-2283980/data/MAv1_csv/CT.csv', headers={'User-Agent': 'open-data-client/1.0'}), timeout=900) as r, open(src + '.part', 'wb') as o: shutil.copyfileobj(r, o)
            os.replace(src + '.part', src)
    xs, ns, ar = [], [], []
    with open(src, newline='') as f:
        rd = csv.reader(f); h = next(rd); ci, ai = h.index('Centroid'), h.index('Area')
        for r in rd:
            try: la, lo = r[ci].split('/'); a = float(r[ai])
            except ValueError: continue
            x, n = fwd(float(lo), float(la))
            if X0 - 50 < x < X1 + 50 and N0 - 50 < n < N1 + 50: xs.append(float(x)); ns.append(float(n)); ar.append(a)
    np.savez_compressed(npz, x=np.array(xs, 'f4'), n=np.array(ns, 'f4'), a=np.array(ar, 'f4')); os.remove(src)
M = np.load(npz); MT = cKDTree(np.column_stack([M['x'], M['n']])); MA = M['a']; log('Model America buildings in the frame', len(MA))

# ---- join and write: one record for each building
os.makedirs(f'{OUT}/r', exist_ok=True)
for f in glob.glob(f'{OUT}/r/*'): os.remove(f)
tot = got = est = 0; H = hashlib.sha256()
for (tx, ty), c in sorted(TILES.items()):
    pts = shapely.points(c); lot = np.full(len(c), -1, 'i8'); pi, gi = PT.query(pts, predicate='within'); lot[pi] = gi
    d, j = MT.query(c, distance_upper_bound=12.0); recs, out = [], []
    for i in range(len(c)):
        r = {}; yr = int(PY[lot[i]]) if lot[i] >= 0 else 0; us = int(PU[lot[i]]) if lot[i] >= 0 else 0; area = float(MA[j[i]]) if np.isfinite(d[i]) else 0.0
        if yr > 1600: r['y'] = yr
        if us in USE: r['u'] = USE[us]
        if area >= 100: r['s'] = int(round(area, -1))
        e = eui(us, yr)
        if e: r['e'] = [None, 'estimate', e, None, None]; est += 1
        if r: out.append(len(recs)); recs.append(r); got += 1
        else: out.append(-1)
    tot += len(c)
    if recs:
        body = gzip.compress(json.dumps({'p': recs, 'b': out}, separators=(',', ':')).encode(), 9, mtime=0); H.update(body); open(f'{OUT}/r/{tx}_{ty}.json.gz', 'wb').write(body)
meta = {'v': H.hexdigest()[:10], 'built': time.strftime('%Y-%m-%d'), 'by': 'building', 'estimated': ['e'],
        'sources': {'y': 'Connecticut parcel layer (year built, use); floor area from Model America v1, Oak Ridge National Laboratory (CC BY 4.0, doi:10.15485/2283980)',
                    'e': 'Energy is an estimate, not a meter reading: a typical figure for the kind and age of building (US EIA RECS 2020 for homes; ENERGY STAR national medians otherwise) times its floor area'}}
json.dump(meta, open(f'{OUT}/r/meta.json', 'w'), separators=(',', ':'))
log('records for', got, 'of', tot, 'buildings;', est, 'with an energy estimate;', sum(os.path.getsize(f) for f in glob.glob(f'{OUT}/r/*')) >> 10, 'kB; version', meta['v'])
