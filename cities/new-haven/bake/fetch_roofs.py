"""Measured roofs from Connecticut's 2023 statewide 3D buildings (CT GIS Office, built by Dewberry from the 2023 LiDAR; CC0).

Each building in the state's file is a set of flat faces: roof planes, walls and a floor. This keeps the roof planes,
turns them into triangles in the city's own metres, and works out where walls must drop from them (every roof edge that
no second roof face shares). The result is written one file per map tile, $G/roofs/<tx>_<ty>.pkl, which tools/bake/bake.py
reads if it is there and uses in place of a footprint pushed up to one height.

The state delivered the buildings in blocks. Block 3 covers New Haven and everything east of about 73.0 W, block 2 the
towns west of that. Each is a download of 500 to 600 MB, once, into $G/b3d.

usage: fetch_roofs.py <geo folder>
"""
import os, sys, glob, math, pickle, time, zipfile, collections, urllib.request, warnings
import numpy as np, shapely, pyogrio, mapbox_earcut as earcut
from rasterio.warp import transform
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', 'tools', 'bake'))
from geo import *

G = sys.argv[1]; D = G + '/b3d'; OUT = G + '/roofs'; os.makedirs(D, exist_ok=True); os.makedirs(OUT, exist_ok=True)
URL = 'https://cteco.uconn.edu/download/buildings/2023/CT_3D_Buildings_Block%d_2023.zip'
BLOCKS = (3, 2)  # the state delivered its buildings in blocks: 3 holds New Haven and east, 2 the towns west of about 73.0 W
FT = 0.3048006096012192  # US survey foot
CH = 4000  # buildings read at a time
TOL = 0.15  # a roof outline point this close (m) to the line between its neighbours is dropped
t0 = time.time()
def log(*a): print('roofs:', *a, f'{time.time() - t0:.0f} s', flush=True)

def gdb_of(b):
    """The unpacked file geodatabase of one block, downloading and unpacking it on first use."""
    d = f'{D}/CT_3D_Buildings_Block{b}_2023'; found = glob.glob(d + '/**/*.gdb', recursive=True) or glob.glob(f'{D}/**/*Block{b}*/**/*.gdb', recursive=True)
    if found: return found[0]
    z = f'{D}/block{b}.zip'
    if not os.path.exists(z):
        log(f'downloading block {b} of the state 3D buildings, about 550 MB')
        req = urllib.request.Request(URL % b, headers={'User-Agent': 'open-data-client/1.0'})
        with urllib.request.urlopen(req, timeout=120) as r, open(z + '.part', 'wb') as f:
            while True:
                x = r.read(1 << 22)
                if not x: break
                f.write(x)
        os.replace(z + '.part', z)
    zipfile.ZipFile(z).extractall(D)
    return (glob.glob(d + '/**/*.gdb', recursive=True) or glob.glob(f'{D}/**/*Block{b}*/**/*.gdb', recursive=True))[0]

warnings.simplefilter('ignore')
# the city's bounds in the file's own coordinates (Connecticut state plane, US survey feet)
bx, by = transform('EPSG:4326', 'EPSG:6434', [W, E, W, E], [S, S, N, N]); bb = (min(bx), min(by), max(bx), max(by))
tiles = collections.defaultdict(list); nb = nf = nt = nv_all = nw = 0
seen = set()  # a building on the seam between two blocks may be in both

def faces_of(geoms):
    """Every face of every building: (building index of each face, start of each face in the points, points as x, n, z in metres)."""
    parts, bi = shapely.get_parts(geoms, return_index=True)
    c, fi = shapely.get_coordinates(parts, include_z=True, return_index=True)
    lon, lat = transform('EPSG:6434', 'EPSG:4326', c[:, 0], c[:, 1]); x, n = fwd(np.asarray(lon), np.asarray(lat))
    start = np.flatnonzero(np.r_[True, fi[1:] != fi[:-1]])
    return bi, start, np.column_stack([x, n, c[:, 2] * FT])

for GDB, name in [(g, name) for g in map(gdb_of, BLOCKS) for name, _ in pyogrio.list_layers(g)]:
    tb = pyogrio.read_info(GDB, layer=name)['total_bounds']
    if not (tb[0] < bb[2] and tb[2] > bb[0] and tb[1] < bb[3] and tb[3] > bb[1]): continue
    # read in chunks and pick by position here: the spatial index of at least one layer (Block02_B3) is broken, and a
    # read filtered by it returns almost nothing
    total = pyogrio.read_info(GDB, layer=name)['features']; kept = 0
    for a in range(0, total, CH):
        gs = shapely.from_wkb(pyogrio.raw.read(GDB, layer=name, columns=[], skip_features=a, max_features=CH)[2]); b = shapely.bounds(gs)
        gs = gs[(b[:, 0] < bb[2]) & (b[:, 2] > bb[0]) & (b[:, 1] < bb[3]) & (b[:, 3] > bb[1])]; kept += len(gs)
        if not len(gs): continue
        bi, start, P = faces_of(gs); end = np.r_[start[1:], len(P)]
        # one building's faces are a run of consecutive faces
        fb = np.flatnonzero(np.r_[True, bi[1:] != bi[:-1]]); fe = np.r_[fb[1:], len(bi)]
        for f0, f1 in zip(fb, fe):
            p0, p1 = start[f0], end[f1 - 1]; zb = float(P[p0:p1, 2].min()); roofs = []
            for f in range(f0, f1):
                q = P[start[f]:end[f]]
                if len(q) < 4: continue
                q = q[:-1]  # the ring repeats its first point
                x, n = q[:, 0], q[:, 1]; ar = 0.5 * float(np.dot(x, np.roll(n, -1)) - np.dot(np.roll(x, -1), n))
                if abs(ar) < 0.1 or q[:, 2].max() < zb + 1.8: continue  # a wall seen from above has no area; the floor lies on the ground
                roofs.append(q if ar > 0 else q[::-1])  # anticlockwise from above, so the inside is on the left of every edge
            if not roofs: continue
            # which roof edges are open (no second roof face shares them): a wall drops from each of those
            keys = [[tuple(v) for v in np.round(q * 20).astype(np.int64).tolist()] for q in roofs]; edges = set()
            for key in keys:
                for i in range(len(key)): edges.add((key[i], key[(i + 1) % len(key)]))
            V, I, walls, nv = [], [], [], 0
            for q, key in zip(roofs, keys):
                k = len(q); op = np.array([(key[(i + 1) % k], key[i]) not in edges and key[i] != key[(i + 1) % k] for i in range(k)])  # edge i runs from point i
                # the survey traces a straight roof edge through many points; one that lies on the line between its
                # neighbours, with the same kind of edge on both sides, adds triangles and nothing else
                keep = np.ones(k, bool)
                if k > 3:
                    a_, b_, c_ = np.roll(q, 1, axis=0), q, np.roll(q, -1, axis=0); d = c_[:, :2] - a_[:, :2]; ln = np.hypot(d[:, 0], d[:, 1]) + 1e-9
                    off = np.abs(d[:, 0] * (b_[:, 1] - a_[:, 1]) - d[:, 1] * (b_[:, 0] - a_[:, 0])) / ln; along = ((b_[:, :2] - a_[:, :2]) * d).sum(1) / ln ** 2
                    keep = ~((off < TOL) & (along > 0) & (along < 1) & (np.roll(op, 1) == op))
                    if keep.sum() < 3: keep[:] = True
                # an edge that loses its end point carries on to the next kept point; its kind was the same by the rule above
                q2 = q[keep]; op2 = op[keep]; k2 = len(q2)
                t = np.array([[0, 1, 2]]) if k2 == 3 else earcut.triangulate_float64(q2[:, :2].copy(), np.array([k2], 'u4')).reshape(-1, 3)
                if not len(t): continue
                V.append(q2); I.append(t + nv); nv += k2
                for i in np.flatnonzero(op2): walls.append((nv - k2 + i, nv - k2 + (i + 1) % k2))
            if not V or not walls: continue
            V = np.concatenate(V); T = np.concatenate(I); walls = np.array(walls)
            try:
                fp = shapely.union_all(shapely.polygons([q[:, :2] for q in roofs]), grid_size=0.02)
                if not fp.is_valid: fp = fp.buffer(0)
            except Exception:
                fp = shapely.convex_hull(shapely.multipoints(V[:, :2]))
            if fp.is_empty or fp.area < 6: continue
            cx, cn = fp.centroid.coords[0]; key = (round(cx), round(cn), round(fp.area / 5))
            if key in seen: continue
            seen.add(key)
            V = V.copy(); V[:, 2] -= zb; Wl = walls
            # (footprint, roof points, roof triangles and open edges as indices into them, roof top); heights are above the building's own ground
            rec = (shapely.to_wkb(fp), V.astype('f4'), T.astype('u2' if len(V) < 65536 else 'u4'), Wl.astype('u2' if len(V) < 65536 else 'u4'), float(V[:, 2].max()))
            x0, n0, x1, n1 = fp.bounds; nb += 1; nt += len(T); nf += len(roofs); nv_all += len(V); nw += len(Wl)
            # in every tile it comes within 150 m of, so that a tile finds all the roofs its own buildings may need
            for tx in range(int((x0 - 150) // TILE), int((x1 + 150) // TILE) + 1):
                for ty in range(int((n0 - 150) // TILE), int((n1 + 150) // TILE) + 1):
                    if TX0 <= tx <= TX1 and TY0 <= ty <= TY1: tiles[(tx, ty)].append(rec)
    log(name, kept, 'of', total, 'buildings in the city')

for f in os.listdir(OUT):
    if f.endswith('.pkl'): os.remove(OUT + '/' + f)
for (tx, ty), recs in tiles.items(): pickle.dump(recs, open(f'{OUT}/{tx}_{ty}.pkl', 'wb'), protocol=4)
open(OUT + '/v2', 'w').write('1')
log(f'{nb} buildings, {nf} roof faces, {nv_all} roof points, {nt} roof triangles, {nw} wall edges, in {len(tiles)} tiles')
