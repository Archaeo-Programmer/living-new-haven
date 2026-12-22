"""Bake a city into quantized binary tiles for the renderer, from worldwide data: OpenStreetMap, Overture Maps and
open elevation tiles. Adapted from the bake in github.com/seanhorgan/living-kerry and living-dublin (MIT).
The place comes from cities/<CITY>/city.json; what only a local knows comes from the optional bake.json and
areas.geojson beside it (see docs/NEW_CITY.md).

  web/public/city/
    meta.json                     frame constants, tile list, labels, areas
    height.bin                    int16 (1/16 m) terrain grid
    g/{x}_{y}.bin                 ground, 1 km
    f/{x}_{y}.bin                 ground, 4 km far LOD
    b/{x}_{y}.bin  m/  l/         buildings: full, mid, far (4 km)
    t/{x}_{y}.bin                 trees + street lights
"""
import sys, os, json, struct, pickle, gzip, math, time, collections, traceback, re, heapq, warnings
import numpy as np, shapely, mapbox_earcut as earcut
from shapely.geometry import box, Polygon
from shapely import STRtree
from scipy.spatial import cKDTree
import shapely.ops
from scipy import ndimage
from rasterio.features import rasterize
from rasterio.transform import Affine
from multiprocessing import Pool
sys.path.insert(0, __file__.rsplit('/', 1)[0])
from geo import *

GEO, OUT = sys.argv[1], sys.argv[2]
# what only someone local knows, all optional: {"fresh": [names of dammed or fresh water], "dense": [area names], "landmarks": [[regex, style, tint]]}
BAKE = json.load(open(os.path.join(CITY_DIR, 'bake.json'), encoding='utf8')) if os.path.exists(os.path.join(CITY_DIR, 'bake.json')) else {}
ONLY = sys.argv[3] if len(sys.argv) > 3 else ''
Q = 16.0
for d in 'gfbmlt': os.makedirs(f'{OUT}/{d}', exist_ok=True)
MAT = {k: i for i, k in enumerate(['land', 'park', 'wood', 'grass', 'pitch', 'cemetery', 'golf', 'beach', 'wetland', 'rock', 'residential', 'commercial', 'industrial', 'campus', 'railyard', 'construction', 'parking', 'plaza', 'aerodrome', 'apron', 'pier', 'seawall', 'track', 'playground', 'scrub', 'reserve', 'pool', 'sidewalk', 'footpath', 'service', 'street', 'avenue', 'highway', 'runway', 'taxiway', 'rail', 'breakwater', 'water', 'deckside', 'busway', 'concourse'])}
t0 = time.time()
def log(*a): print(f'[{time.time() - t0:6.1f}]', *a, flush=True)

# ------------------------------------------------------------------ inputs
L = pickle.load(open(GEO + '/osm/layers.pkl', 'rb'))
import duckdb
con = duckdb.connect()
ov = con.execute(f"select subtype, class, name, is_salt, wkb from '{GEO}/overture/water.parquet' where subtype not in ('physical','human_made')").fetchall()
ocean = [to_local(shapely.from_wkb(bytes(r[4]))) for r in ov if r[0] == 'ocean']
ocean = [g if g.is_valid else g.buffer(0) for g in ocean]
inland = [(g, n) for g, w, n, s, td in L['water'] if g.area > 200 and w not in ('wastewater',)]
big_ocean = shapely.union_all(ocean) if ocean else Polygon()
shapely.prepare(big_ocean)
piers = [g for g, k, fl in L['pier'] if fl != 'yes' and g.area > 20]
log('water', len(ocean), len(inland), 'piers', len(piers))

# height grid: smooth DTM from Terrarium, water filled from nearest shore
dtm = np.load(GEO + '/ras/dtm10f.npy'); H10, W10 = dtm.shape; N_END = (TY1 + 1) * TILE
# LiDAR, where a city's own recipe has fetched it. ras/hag2.npy is height above the ground of ras/dtm10.npy:
# decimetres on a 2 m grid over the whole frame, row 0 at the north edge, 65535 where unknown.
DTM10 = dtm.copy()
HAG = np.load(GEO + '/ras/hag2.npy', mmap_mode='r') if os.path.exists(GEO + '/ras/hag2.npy') else None
# The state's or city's own photograph from above, where a recipe has fetched it: ras/ortho2.npy, red green blue on the
# same 2 m grid as the heights. A building's roof then takes the colour it has in the photograph.
ORTHO = np.load(GEO + '/ras/ortho2.npy', mmap_mode='r') if HAG is not None and os.path.exists(GEO + '/ras/ortho2.npy') else None
if ORTHO is not None and ORTHO.shape[:2] != HAG.shape: ORTHO = None
def roof_code(g, h):
    """The roof colour of a footprint as one byte, 32 to 255, or 0 where there is no photograph of it. The colour is the
    middle value of the photograph's pixels that are on the building and stand at roof height, so lawns, drives and
    most overhanging trees are left out. Brightness in 14 steps and one of sixteen colour leans (ROOF_LEAN)."""
    if ORTHO is None: return 0
    x0, n0, x1, n1 = g.bounds; c0, c1 = max(0, int((x0 - GX0) // 2)), min(HAG.shape[1], int((x1 - GX0) // 2) + 1); r0, r1 = max(0, int((N_END - n1) // 2)), min(HAG.shape[0], int((N_END - n0) // 2) + 1)
    if c1 <= c0 or r1 <= r0: return 0
    xx, nn = np.meshgrid(GX0 + (np.arange(c0, c1) + .5) * 2, N_END - (np.arange(r0, r1) + .5) * 2); hg = np.asarray(HAG[r0:r1, c0:c1]).astype('f4') / 10
    inside = shapely.contains_xy(g, xx, nn); m = inside & (hg > max(2.0, h * .5)) & (hg < h + 4.0)
    if m.sum() < 3: m = inside
    px = np.asarray(ORTHO[r0:r1, c0:c1])[m].astype('f4') / 255
    px = px[px.max(axis=1) > .02]
    if len(px) < 2: return 0
    R, Gc, Bc = np.median(px, axis=0); Y = .299 * R + .587 * Gc + .114 * Bc
    yi = int(np.clip(round((Y - .10) / .058), 0, 13)); d = ROOF_LEAN - np.array([(Bc - Y) * .8, (R - Y) * .8])
    return 32 + yi * 16 + int(np.argmin((d * d).sum(axis=1)))
# the sixteen leans a roof colour can have, as (blue minus brightness, red minus brightness); the building shader holds the same list
ROOF_LEAN = np.array([(0, 0), (-.03, .025), (-.06, .05), (-.09, .08), (-.08, .14), (-.10, .04), (.03, -.025), (.06, -.05), (.10, -.08), (-.02, -.04), (0, -.10), (-.07, -.01), (0, .05), (-.03, 0), (.03, 0), (-.10, .20)])

def top(x, n):
    """The highest surface the LiDAR saw at each point, as a height. NaN where unknown."""
    x, n = np.atleast_1d(np.asarray(x, float)), np.atleast_1d(np.asarray(n, float))
    c = np.clip(((x - GX0) / 2).astype(int), 0, HAG.shape[1] - 1); r = np.clip(((N_END - n) / 2).astype(int), 0, HAG.shape[0] - 1); v = HAG[r, c].astype('f4')
    return np.where(v > 60000, np.nan, v / 10) + ndimage.map_coordinates(DTM10, [(N_END - n) / 10 - .5, (x - GX0) / 10 - .5], order=1, mode='nearest')
def top_along(p, w):
    """That surface along a line of points, as the middle of five readings across a strip w wide, and how rough the strip is."""
    m = len(p); dv = np.gradient(p, axis=0) if m > 2 else np.broadcast_to(p[-1] - p[0], p.shape)
    o = np.column_stack([-dv[:, 1], dv[:, 0]]) / (np.linalg.norm(dv, axis=1, keepdims=True) + 1e-9); q = min(3.0, 0.35 * max(w, 1.5))
    S_ = np.stack([top(p[:, 0] + o[:, 0] * q * f, p[:, 1] + o[:, 1] * q * f) for f in (-1, -.5, 0, .5, 1)])
    with np.errstate(all='ignore'), warnings.catch_warnings():
        warnings.simplefilter('ignore'); return np.nanmedian(S_, axis=0), float(np.nanmedian(np.nanmax(S_[1:4], axis=0) - np.nanmin(S_[1:4], axis=0)))
def roof(g):
    """A building's height as the 2023 survey measured it: the level four fifths of its footprint lies under, so a mast or a
    tree leaning over one corner does not set it. None where there is no survey, nothing stood there when it was flown, or
    a small building cannot be told from the trees around it."""
    if HAG is None: return None
    x0, n0, x1, n1 = g.bounds; c0, c1 = max(0, int((x0 - 8 - GX0) // 2)), min(HAG.shape[1], int((x1 + 8 - GX0) // 2) + 1); r0, r1 = max(0, int((N_END - n1 - 8) // 2)), min(HAG.shape[0], int((N_END - n0 + 8) // 2) + 1)
    if c1 <= c0 or r1 <= r0: return None
    xx, nn = np.meshgrid(GX0 + (np.arange(c0, c1) + .5) * 2, N_END - (np.arange(r0, r1) + .5) * 2); a = np.asarray(HAG[r0:r1, c0:c1]); v = a[shapely.contains_xy(g, xx, nn)]; v = v[v < 60000]
    if len(v) < 3: return None
    p20, p35, h = (float(t) / 10 for t in np.percentile(v, [20, 35, 80]))
    if g.area < 400:  # a house: trees over part of the roof show as a wide spread, and then the lower part is the roof
        if h - p20 > 5: h = p35
        if h > 11:  # tall for its size: believed only where it stands clear of what is around it
            rv = a[shapely.contains_xy(g.buffer(7), xx, nn) & ~shapely.contains_xy(g.buffer(2), xx, nn)]; rv = rv[rv < 60000]
            if len(rv) and float(np.median(rv)) / 10 > 0.75 * h: return None
    return round(h, 1) if h > 2.5 else None
APP = {'tree': None, 'over': set()}  # where measured bridges that stand clear of the land meet it; the bridges carve() found passing over a way
def true_along(x, n, t):
    """The surveyed ground under a way: the highest of the point itself and 12 m either way along it, so that the end of a
    bridge, which the 10 m ground blurs into the gap it spans, reads as the bank it stands on."""
    x, n = np.atleast_1d(np.asarray(x, float)), np.atleast_1d(np.asarray(n, float)); t = np.broadcast_to(np.asarray(t, float).reshape(-1, 2), (len(x), 2)); t = t / (np.linalg.norm(t, axis=1, keepdims=True) + 1e-9)
    return np.max([ndimage.map_coordinates(DTM10, [(N_END - (n + t[:, 1] * f)) / 10 - .5, ((x + t[:, 0] * f) - GX0) / 10 - .5], order=1, mode='nearest') for f in (-12.0, 0.0, 12.0)], axis=0)
def tangents(p):
    return np.gradient(p, axis=0) if len(p) > 2 else np.broadcast_to(p[-1] - p[0], p.shape)
def lift_at(x, n, t):
    """How far a road stands above the drawn land near a measured bridge. The drawn land is too coarse to hold an embankment
    with a street cut through it, so near a bridge a road keeps the height the survey gives its own ground. 0 elsewhere."""
    x, n = np.atleast_1d(np.asarray(x, float)), np.atleast_1d(np.asarray(n, float))
    if APP['tree'] is None: return np.zeros(len(x))
    d = APP['tree'].query(np.column_stack([x, n]))[0]; g = ndimage.map_coordinates(DTM10, [(N_END - n) / 10 - .5, (x - GX0) / 10 - .5], order=1, mode='nearest')
    g = g + (true_along(x, n, t) - g) * np.clip((30 - d) / 15, 0, 1)  # right at a bridge end, the bank and not the gap beside it
    return np.clip(g - height(x, n) - 0.8, 0, 12) * np.clip((150 - d) / 80, 0, 1)
def level_decks(out, items):
    """Road decks that overlap side by side (carriageways, a ramp leaving) are one structure and stand at one height."""
    ks = [k for k in out if items[k][1] <= 5 and k[0] == 'r']
    if len(ks) < 2: return
    P = np.vstack([out[k][1] for k in ks]); Z = np.concatenate([out[k][2] for k in ks]); own = np.concatenate([np.full(len(out[k][1]), i) for i, k in enumerate(ks)]); W = np.concatenate([np.full(len(out[k][1]), items[k][2]) for k in ks])
    T = np.vstack([np.gradient(out[k][1], axis=0) if len(out[k][1]) > 2 else np.broadcast_to(out[k][1][-1] - out[k][1][0], out[k][1].shape) for k in ks]); T = T / (np.linalg.norm(T, axis=1, keepdims=True) + 1e-9)
    pr = cKDTree(P).query_pairs(16.0, output_type='ndarray')
    if not len(pr): return
    i, j = pr[:, 0], pr[:, 1]; ok = (own[i] != own[j]) & (np.abs((T[i] * T[j]).sum(1)) > 0.9) & (np.linalg.norm(P[i] - P[j], axis=1) < (W[i] + W[j]) / 2 + 1.0) & (np.abs(Z[i] - Z[j]) < 2.5); i, j = i[ok], j[ok]
    if not len(i): return
    for _ in range(6):
        acc = Z.copy(); cnt = np.ones(len(Z)); np.add.at(acc, i, Z[j]); np.add.at(acc, j, Z[i]); np.add.at(cnt, i, 1); np.add.at(cnt, j, 1); Z = acc / cnt
    o = 0
    for k in ks: m = len(out[k][1]); out[k][2] = np.maximum(Z[o:o + m], height(out[k][1][:, 0], out[k][1][:, 1]) + 0.1); o += m
def hidden(ps, w, total):
    """True where a path's deck cannot be seen from above: trees stand as high on both sides of it as over it, or it reads far higher than so short a span could be."""
    c, sides = [], [[], []]
    for p in ps:
        dv = np.gradient(p, axis=0) if len(p) > 2 else np.broadcast_to(p[-1] - p[0], p.shape)
        o = np.column_stack([-dv[:, 1], dv[:, 0]]) / (np.linalg.norm(dv, axis=1, keepdims=True) + 1e-9); q = w / 2 + 6.0
        g = ndimage.map_coordinates(DTM10, [(N_END - p[:, 1]) / 10 - .5, (p[:, 0] - GX0) / 10 - .5], order=1, mode='nearest'); c.append(top_along(p, w)[0] - g)
        for f, sd in ((-1, sides[0]), (1, sides[1])): sd.append(top(p[:, 0] + o[:, 0] * q * f, p[:, 1] + o[:, 1] * q * f) - g)
    with np.errstate(all='ignore'), warnings.catch_warnings():
        warnings.simplefilter('ignore'); c = float(np.nanmedian(np.concatenate(c))); lo = min(float(np.nanmedian(np.concatenate(sd))) for sd in sides)
    return c > 4.0 and (lo > c - 3.0 or (c > 12.0 and total < 80.0))
T10 = Affine(10, 0, GX0, 0, -10, N_END)
wet_geoms = [g for g in ocean + [g for g, _ in inland] if not g.is_empty]
wet = rasterize([(g, 1) for g in wet_geoms], out_shape=dtm.shape, transform=T10, dtype='u1', all_touched=True).astype(bool) if wet_geoms else np.zeros(dtm.shape, bool)
pier_r = rasterize([(g, 1) for g in piers], out_shape=dtm.shape, transform=T10, dtype='u1').astype(bool) if piers else np.zeros_like(wet)
wet &= ~pier_r
dtm[pier_r & (dtm < 2.2)] = 2.6
if wet.any() and (~wet).any():
    idx = ndimage.distance_transform_edt(wet, return_distances=False, return_indices=True)
    land10 = dtm[idx[0], idx[1]]
else:
    land10 = dtm.copy()
land10 = ndimage.gaussian_filter(land10, 0.9)
land10 = np.maximum(land10, 1.15)
gx = GX0 + np.arange(GW) * CELL; gn = GN0 + np.arange(GH) * CELL
HG = ndimage.map_coordinates(land10, np.meshgrid((N_END - gn) / 10 - .5, (gx - GX0) / 10 - .5, indexing='ij'), order=1, mode='nearest').astype('f4')
HG = np.round(HG * Q) / Q
LOWG = ndimage.minimum_filter(ndimage.gaussian_filter(HG, 1), 13); LOWG = ndimage.gaussian_filter(LOWG, 4)
log('height grid', HG.shape, float(HG.min()), float(HG.max()))
def bil(G, x, n):
    fx = np.clip((np.asarray(x) - GX0) / CELL, 0, GW - 1.001); fn = np.clip((np.asarray(n) - GN0) / CELL, 0, GH - 1.001)
    i, j = fx.astype(int), fn.astype(int); a, b = fx - i, fn - j
    return (G[j, i] * (1 - a) + G[j, i + 1] * a) * (1 - b) + (G[j + 1, i] * (1 - a) + G[j + 1, i + 1] * a) * b
def height(x, n): return bil(HG, x, n)
def surface(x, n):
    """The drawn land at a point. drape() draws each grid cell as two flat triangles, which differ a little from bil() inside the cell."""
    fx = np.clip((np.asarray(x, float) - GX0) / CELL, 0, GW - 1.001); fn = np.clip((np.asarray(n, float) - GN0) / CELL, 0, GH - 1.001)
    i, j = fx.astype(int), fn.astype(int); a, b = fx - i, fn - j
    z00, z10, z01, z11 = HG[j, i], HG[j, i + 1], HG[j + 1, i], HG[j + 1, i + 1]
    return np.where(a + b <= 1, z00 + a * (z10 - z00) + b * (z01 - z00), z11 + (1 - a) * (z01 - z11) + (1 - b) * (z10 - z11))

# water levels: lakes, ponds and anything the city lists as fresh stay level; water open to the sea follows the tide
def water_level(g):
    b = shapely.get_coordinates(g.exterior if g.geom_type == 'Polygon' else g.geoms[0].exterior); h = height(b[:, 0], b[:, 1]) if len(b) else np.array([2.])
    p10, p60 = np.percentile(h, [8, 60]); return float(p10), float(p60)
FRESH = ('Lake', 'Pond', 'Reservoir', 'Lough', 'Loch', 'Lac ', 'Lago') + tuple(BAKE.get('fresh', []))
def fresh(n): return any(k in (n or '') for k in FRESH)
W_ITEMS = []
for g, n in inland:
    for p in shapely.get_parts(g):
        lo, hi = water_level(p); tidal = False
        if not big_ocean.is_empty and lo < 2.2 and p.area > 3000 and p.distance(big_ocean) < 15:
            tidal = p.buffer(10).intersection(big_ocean).area > 20
        lvl = None if (hi - lo > 5 and p.area > 60000) else max(0.6, lo - 0.5)
        W_ITEMS.append((p, lvl, tidal and not fresh(n), n))
names = [w[3] for w in W_ITEMS if w[2]]; log('tidal inland polys', len(names), [x for x in names if x][:20])
wt_geo = [w[0] for w in W_ITEMS]
ocean_parts = [p for g in ocean for p in shapely.get_parts(g)]
wt_tree, oc_tree, pier_tree = STRtree(wt_geo), STRtree(ocean_parts), STRtree(piers)
area_order = ['residential', 'commercial', 'industrial', 'campus', 'aerodrome', 'railyard', 'cemetery', 'reserve', 'park', 'golf', 'wetland', 'wood', 'scrub', 'grass', 'beach', 'rock', 'construction', 'parking', 'apron', 'plaza', 'track', 'pitch', 'playground', 'pool']
AREAS = sorted([(p, c) for g, c, n, s in L['area'] for p in shapely.get_parts(g) if p.geom_type == 'Polygon' and p.area > 20], key=lambda a: (area_order.index(a[1]), -a[0].area))
ar_tree = STRtree([a[0] for a in AREAS])
log('areas', len(AREAS))

# ------------------------------------------------------------------ roads
WIDTH = {0: 3.7, 1: 3.6, 2: 3.5, 3: 3.4, 4: 3.2, 5: 3.0, 6: 2.8, 7: 3.0, 8: 2.0, 9: 2.4}
DEFL = {0: 2, 1: 2, 2: 2, 3: 2, 4: 2, 5: 2, 6: 1, 7: 2, 8: 1, 9: 1}
def lanes(s, d):
    try: return max(1, min(6, int(float(s.split(';')[0]))))
    except Exception: return d
# OpenStreetMap cuts a street wherever a tag changes or a route needs it. Drawn piece by piece, each one ends in a cap and
# starts its dashes and its traffic again, so the pieces of one road that agree in every way that is drawn are joined first.
def joined(rows):
    groups = collections.defaultdict(list)
    for r in rows:
        if not r[4]: groups[(r[1], r[2], r[3], r[5], r[6], r[7], r[8], r[9], r[12])].append(r)
    for rs in groups.values():
        if len(rs) == 1: yield rs[0]; continue
        try: parts = shapely.get_parts(shapely.line_merge(shapely.multilinestrings([r[0] for r in rs]), directed=True))
        except Exception: parts = [r[0] for r in rs]
        for g in parts:
            # the distance along a road is stored modulo 8 km, so a longer one is cut into equal lengths
            n = max(1, int(math.ceil(g.length / 6000)))
            for i in range(n): yield ((g if n == 1 else shapely.ops.substring(g, g.length * i / n, g.length * (i + 1) / n)),) + tuple(rs[0][1:])
# Short bridges that carry ramps over a street side by side cannot be shown as bridges without real heights: each deck sits
# a hand's breadth above the street, and where several fan out or merge their slabs overlap at slightly different heights.
# Those are drawn as ordinary road instead, crossing at grade over bare asphalt. A bridge that stands alone, runs over a
# cutting or a dip, or is longer than 60 m keeps its deck. CROSSINGS collects where the others cross a street or a track.
CROSSINGS = []
def level_overpasses(rows):
    rows = list(rows); br = [i for i, r in enumerate(rows) if r[3] and not r[4] and r[0].geom_type == 'LineString' and r[0].length > 0.05]
    if not br: return rows
    under = [r[0] for r in rows if not r[3] and not r[4] and r[1] <= 5 and r[0].geom_type == 'LineString'] + [r[0] for r in L['rail'] if not r[2] and not r[3]]
    if not under: return rows
    tree = STRtree(under); at, comp = collections.defaultdict(list), {}
    for i in br:
        c = shapely.get_coordinates(rows[i][0])
        for e in (tuple(np.round(c[0, :2], 1)), tuple(np.round(c[-1, :2], 1))): at[e].append(i)
    def root(k):
        while comp.setdefault(k, k) != k: comp[k] = comp[comp[k]]; k = comp[k]
        return k
    for ks in at.values():
        for k in ks[1:]: comp[root(k)] = root(ks[0])
    groups = collections.defaultdict(list)
    for i in br: groups[root(i)].append(i)
    btree = STRtree([rows[i][0] for i in br])
    for ks in groups.values():
        if sum(rows[i][0].length for i in ks) > 60: continue
        # only where decks crowd one another: another bridge, not part of this one, within 10 m
        if not any(root(br[int(j)]) != root(ks[0]) for i in ks for j in btree.query(rows[i][0], predicate='dwithin', distance=10.0)): continue
        zs, pts = [], []
        for i in ks:
            g = rows[i][0]; q = shapely.get_coordinates(shapely.line_interpolate_point(g, np.linspace(0, g.length, max(2, int(g.length / 4) + 1)))); z = np.ravel(height(q[:, 0], q[:, 1])); zs.append(z - np.linspace(z[0], z[-1], len(z)))  # how far the ground strays from a straight run between the ends
            for j in tree.query(g, predicate='crosses'):
                x = shapely.intersection(g, under[j])
                pts += [tuple(v) for v in shapely.get_coordinates(x)[:, :2]]
        zs = np.concatenate(zs)
        if not pts or float(np.abs(zs).max()) > 1.5: continue  # over a cutting or a dip: a real span, keep the deck
        if HAG is not None:  # measured: keep the deck where it stands clear of the land
            up = np.concatenate([top_along(q, 6.0)[0] - np.ravel(height(q[:, 0], q[:, 1])) for q in (shapely.get_coordinates(shapely.line_interpolate_point(rows[i][0], np.linspace(0, rows[i][0].length, max(2, int(rows[i][0].length / 4) + 1)))) for i in ks)])
            if np.isfinite(up).any() and float(np.nanmedian(up)) > 2.0: continue
        CROSSINGS.extend(pts)
        for i in ks: rows[i] = rows[i][:3] + (False,) + rows[i][4:5] + ('0',) + rows[i][6:]
    return rows
# The real road surface, where a city has it (misc/roadsurf.pkl, see cities/new-haven/bake/fetch_roads.py): the outline of
# every carriageway as surveyed, with its true kerbs, corners and islands. It is laid down as asphalt before the strips
# (ground_tile), and each street's strip, which carries the lane lines and the traffic, is made as wide as the real road
# is there, so the strip lies inside the surveyed outline and that outline is what shows. FIT lists the streets fitted.
REAL = REAL_T = KERB_T = None; FIT = set()
if os.path.exists(GEO + '/misc/roadsurf.pkl'):
    _rs = pickle.load(open(GEO + '/misc/roadsurf.pkl', 'rb')); REAL = shapely.from_wkb(_rs['road']); REAL_T = STRtree(REAL); KERB_T = STRtree(shapely.from_wkb(_rs['kerb'])); del _rs
def fitted(g, n, w, c, link):
    """The width of a street's strip, fitted to the real road: twice the distance from its middle line to the nearest
    kerb, taken low (the mapped line seldom runs down the exact middle), never under 2.7 m a lane, and no wider than the
    rule allows plus a fifth. None where the real surface does not cover the street."""
    if REAL is None or g.length < 10: return None
    sd = np.arange(4.0, g.length - 3.9, 8.0); pts = shapely.line_interpolate_point(g, sd if len(sd) else np.array([g.length / 2]))
    ins = np.zeros(len(pts), bool); ins[REAL_T.query(pts, predicate='within')[0]] = True
    if ins.sum() < max(1, 0.6 * len(pts)): return None
    _, d = KERB_T.query_nearest(pts[ins], max_distance=30.0, return_distance=True, all_matches=False)
    if len(d) < max(1, 0.5 * ins.sum()): return None
    lo = min(w, max(2.6, n * 2.7)); return float(np.clip(2 * np.percentile(d, 30) - 0.3, lo, max(lo, w if (c <= 1 or link) else w * 1.2)))
ROADS = []
# roundabouts run one way, in the direction the map draws them, whether or not their streets say so
_f = GEO + '/osm/marks.pkl'; ROUND = [shapely.linestrings(np.array(q)) for q in (pickle.load(open(_f, 'rb')).get('round', []) if os.path.exists(_f) else []) if len(q) > 1]
ROUND_B = shapely.union_all([q.buffer(0.6) for q in ROUND]) if ROUND else None
if ROUND_B is not None: shapely.prepare(ROUND_B)
def on_round(g): return ROUND_B is not None and ROUND_B.intersects(g) and shapely.intersection(g, ROUND_B).length > 0.9 * g.length
for g, c, link, br, tn, ly, name, ln, ow, svc, ref, sw, hw, ms, lit in joined(level_overpasses(L['road'])):
    if tn or g.geom_type != 'LineString' or g.length < 0.05: continue
    one = ow in ('yes', '1', '-1') or on_round(g)
    d = 1 if link else (DEFL[c] if (not one or c in (0,)) else max(1, DEFL[c] - (1 if c > 3 else 0)))
    n = lanes(ln, d); w = n * WIDTH[c]
    if c == 5: w = max(w, 4.8 if one else 6.4); w += 1.4 if not one else 1.8
    if c in (2, 3, 4) and not link: w += 1.4
    if c == 0 or c == 1: w += 2.0
    if c == 6: w = 3.0 if svc in ('driveway', 'parking_aisle', 'alley', 'drive-through') else 4.2
    if c == 8: w = 2.4 if hw in ('cycleway',) else 1.8
    if c == 7: w = 5.0
    mat = {0: 'highway', 1: 'highway', 2: 'avenue', 3: 'avenue', 4: 'street', 5: 'street', 6: 'service', 7: 'plaza', 8: 'footpath', 9: 'footpath'}[c]
    if hw == 'busway': mat = 'busway'
    try: lyr = int(float(ly))
    except Exception: lyr = 0
    if hw == 'footway' and g.length < 4: continue
    if c <= 5 and not br:
        wf = fitted(g, n, w, c, link)
        if wf is not None: w = wf; FIT.add(len(ROADS))
    ROADS.append((g, c, MAT[mat], w, br, lyr, one, n, name, link, lit))
rd_tree = STRtree([r[0] for r in ROADS])
RAILS = [(g, k, br, tn, n, s) for g, k, br, tn, ly, n, s, u in L['rail'] if not tn]
rl_tree = STRtree([r[0] for r in RAILS])
RUN = [(g, k, (float(w) if w.replace('.', '').isdigit() else (45 if k == 'runway' else 22))) for g, k, r, w in L['runway']]
rn_tree = STRtree([r[0] for r in RUN])
log('roads', len(ROADS), 'rails', len(RAILS), 'runways', len(RUN), '| streets fitted to the real road surface:', len(FIT))

# Where streets meet, each is still a strip of its own laid over the others, so lane lines would run on through the
# crossing. PLAIN lists, for each street, the stretches along it (in metres) that lie under a junction and are drawn as
# bare asphalt. TAPER holds the width a street narrows to at an end where the same road carries on with fewer lanes.
# NOCAP marks an end that needs no rounding: where the road simply carries on as another piece, in line with it, and
# where it ends on a junction that other streets already cover (two or more of them, or one running straight through).
# A rounded end there would only show as a disc lying across the road. That leaves dead ends and two-road corners rounded.
RS, NODE, PLAIN, TAPER, NOCAP = {}, collections.defaultdict(list), {}, {}, {}
for k, r in enumerate(ROADS):
    if r[1] > 5: continue  # only streets carry markings; service roads and paths do not break them either
    c = shapely.get_coordinates(r[0])[:, :2]; keys = [tuple(p) for p in np.round(c, 2).tolist()]
    RS[k] = (np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(c, axis=0).T))]), keys)
    for i, key in enumerate(keys): NODE[key].append((k, 1 if i == 0 else 2 if i == len(keys) - 1 else 0))  # 1 it starts here, 2 it ends here, 0 it passes through
def end_dir(k, start):
    """The way road k is heading where it starts (or ends), judged over its first (or last) few metres."""
    s, keys = RS[k]
    j = min(max(int(np.searchsorted(s, 3.0)), 1), len(keys) - 1) if start else min(max(int(np.searchsorted(s, s[-1] - 3.0, 'right')) - 1, 0), len(keys) - 2)
    v = np.subtract(keys[j], keys[0]) if start else np.subtract(keys[-1], keys[j])
    return v / max(float(np.hypot(*v)), 1e-6)
for k, (s, keys) in RS.items():
    w, ll, iv = ROADS[k][3], float(s[-1]), []
    for i, key in enumerate(keys):
        oth = [(j, e) for j, e in NODE[key] if j != k]
        if not oth: continue
        if i == 0 or i == len(keys) - 1:
            if len(oth) > 1 or not oth[0][1]: NOCAP.setdefault(k, [False, False])[0 if i == 0 else 1] = True
            if len(oth) == 1 and oth[0][1]:  # one road carries on from here: no junction, but it may be narrower
                wj = ROADS[oth[0][0]][3]
                if wj < w - 0.3: TAPER.setdefault(k, [None, None])[0 if i == 0 else 1] = wj
                if abs(float(np.dot(end_dir(k, i == 0), end_dir(oth[0][0], oth[0][1] == 1)))) > 0.97: NOCAP.setdefault(k, [False, False])[0 if i == 0 else 1] = True
                continue
            # a junction, but the road may still be carrying on narrower beyond it: the same street past a ramp or a side
            # street, or one-way roads merging into this one or parting from it. Either way it narrows to meet them.
            me = 1 if i == 0 else 2; wj = None
            same = [j for j, e in oth if e and ROADS[j][8] and ROADS[j][8] == ROADS[k][8] and ROADS[j][1] == ROADS[k][1] and not ROADS[j][9]]
            if len(same) == 1: wj = ROADS[same[0]][3]
            elif ROADS[k][6] and all(e and e != me and (ROADS[j][6] or ROADS[j][9]) for j, e in oth):
                d = end_dir(k, i == 0)
                if all(float(np.dot(d, end_dir(j, e == 1))) > 0.7 for j, e in oth): wj = max(ROADS[j][3] for j, _ in oth)
            if wj is not None and wj < w - 0.3: TAPER.setdefault(k, [None, None])[0 if i == 0 else 1] = wj
        else:
            oth = [(j, e) for j, e in oth if not ROADS[j][9]]  # a ramp joining does not break the lines of the road it joins
            if not oth: continue
        rad = min(16.0, max(3.0, max(ROADS[j][3] for j, _ in oth) / 2 + 2.0))
        iv.append([max(0.0, float(s[i]) - rad), min(ll, float(s[i]) + rad)])
    if iv:
        iv.sort(); out = [iv[0]]
        for a, b in iv[1:]:
            if a <= out[-1][1] + 4: out[-1][1] = max(out[-1][1], b)
            else: out.append([a, b])
        PLAIN[k] = out
# The traffic drawn on a road is placed by distance along it. Where one road carries on as the next piece (a bridge, a
# change of lanes or name), the next piece counts on from where this one stopped, so cars do not change at the join.
ALONG = {}
def _chain():
    nxt, has_prev = {}, set()
    for k, (s, keys) in RS.items():
        best = None
        for j, e in NODE[keys[-1]]:
            if j == k or e != 1 or j in has_prev: continue
            d = float(np.dot(end_dir(k, False), end_dir(j, True))); same = (ROADS[j][1] == ROADS[k][1]) + (ROADS[j][7] == ROADS[k][7]) + (bool(ROADS[j][9]) == bool(ROADS[k][9]))
            if d > 0.8 and (best is None or (same, d) > best[0]): best = ((same, d), j)
        if best: nxt[k] = best[1]; has_prev.add(best[1])
    for k in RS:
        if k in has_prev: continue
        a, seen = 0.0, set()
        while k is not None and k not in seen: ALONG[k] = a % 4000.0; seen.add(k); a += float(RS[k][0][-1]); k = nxt.get(k)
_chain()
def taper_len(k): return min(24.0, float(RS[k][0][-1]) * 0.45)
def width_along(k, s):
    """Width of road k at each distance s along it: one number, or an array where it narrows to meet the next piece."""
    w, t = ROADS[k][3], TAPER.get(k)
    if t is None: return w
    s = np.asarray(s, float); ll = float(RS[k][0][-1]); tl = max(taper_len(k), 0.01); out = np.full(s.shape, float(w))
    if t[0] is not None: out += (t[0] - w) * np.clip(1 - s / tl, 0, 1)
    if t[1] is not None: out += (t[1] - w) * np.clip(1 - (ll - s) / tl, 0, 1)
    return out
def sections(k, c, s0):
    """One clipped piece of road k (points c, starting s0 metres along it), cut where its markings stop and start again.
    Yields (points, distance along at each point, plain, (cap at start, cap at end)). A stretch that is narrowing is plain
    too, since lane lines squeezed into a funnel read as a fault. Only the road's own two ends are rounded, never the cut
    a tile's edge makes, and not an end where it carries straight on as another piece."""
    s = s0 + np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(c, axis=0).T))])
    iv = list(PLAIN.get(k, ())); t = TAPER.get(k); ll = float(ROADS[k][0].length); nc = NOCAP.get(k, (False, False))
    caps = (bool(s[0] < 0.5 and not nc[0]), bool(s[-1] > ll - 0.5 and not nc[1]))
    if not iv and t is None: yield c, s, False, caps; return
    if t is not None:
        if t[0] is not None: iv.append([0.0, taper_len(k)])
        if t[1] is not None: iv.append([ll - taper_len(k), ll])
    cuts = [x for ab in iv for x in ab]; inner = lambda x: s[0] + 0.5 < x < s[-1] - 0.5
    extra = [x for x in ((taper_len(k), ll - taper_len(k)) if t is not None else ()) if inner(x)]
    cuts = sorted({x for x in cuts if inner(x)}); marks = sorted(set(cuts) | set(extra))
    if marks:
        add = np.column_stack([np.interp(marks, s, c[:, 0]), np.interp(marks, s, c[:, 1])])
        sa = np.concatenate([s, marks]); o = np.argsort(sa, kind='stable'); c, s = np.vstack([c, add])[o], sa[o]
    edges = [float(s[0])] + cuts + [float(s[-1])]
    for q in range(len(edges) - 1):
        a, b = edges[q], edges[q + 1]; i0, i1 = int(np.searchsorted(s, a - 1e-6)), int(np.searchsorted(s, b + 1e-6))
        if i1 - i0 < 2: continue
        mid = (a + b) / 2
        yield c[i0:i1], s[i0:i1], any(x <= mid <= y for x, y in iv), (q == 0 and caps[0], q == len(edges) - 2 and caps[1])
# where a level overpass crosses a street, both are bare asphalt, as at any other junction
for x, n in CROSSINGS:
    pt = shapely.points(x, n); ks = [int(k) for k in rd_tree.query(pt.buffer(0.5), predicate='intersects') if int(k) in RS]
    if len(ks) < 2: continue
    rad = min(16.0, max(3.0, max(ROADS[k][3] for k in ks) / 2 + 2.0))
    for k in ks:
        sx = float(shapely.line_locate_point(ROADS[k][0], pt)); ll = float(RS[k][0][-1]); iv = sorted(list(PLAIN.get(k, ())) + [[max(0.0, sx - rad), min(ll, sx + rad)]]); out = [list(iv[0])]
        for a_, b_ in iv[1:]:
            if a_ <= out[-1][1] + 4: out[-1][1] = max(out[-1][1], b_)
            else: out.append([a_, b_])
        PLAIN[k] = out
# Roads that run into one another side by side (a ramp leaving or joining, a road that splits into ramps fanning out from
# one point) are still strips laid over each other, each with its own lines and its own traffic, and where they overlap
# those cross. So only one is marked there, the main road or else the wider one: the others are bare asphalt without
# traffic along the stretch where they lie more than a metre into it. MERGE holds those stretches for each road.
MERGE = {}
def _merges():
    rank = lambda k: (not ROADS[k][9], ROADS[k][3], -k); tot = 0.0
    for k in list(RS):
        g, w = ROADS[k][0], ROADS[k][3]; ll = float(g.length)
        if ll < 6: continue
        cand = [j for j in (int(j) for j in rd_tree.query(g, predicate='dwithin', distance=w / 2 + 12.0)) if j != k and j in RS and rank(j) > rank(k) and bool(ROADS[j][4]) == bool(ROADS[k][4]) and ROADS[j][5] == ROADS[k][5]]
        if not cand: continue
        sd = np.arange(1.0, ll - 0.5, 3.0)
        if len(sd) < 2: continue
        pts = shapely.line_interpolate_point(g, sd); t = shapely.get_coordinates(shapely.line_interpolate_point(g, np.minimum(sd + 1, ll))) - shapely.get_coordinates(shapely.line_interpolate_point(g, sd - 1)); hit = np.zeros(len(sd), bool)
        for j in cand:
            gj, wj = ROADS[j][0], ROADS[j][3]; near = shapely.distance(gj, pts) < (w + wj) / 2 - 1.0
            if not near.any(): continue
            sj = shapely.line_locate_point(gj, pts); tj = shapely.get_coordinates(shapely.line_interpolate_point(gj, np.clip(sj + 1, 0, gj.length))) - shapely.get_coordinates(shapely.line_interpolate_point(gj, np.clip(sj - 1, 0, gj.length)))
            hit |= near & (sj > 0.5) & (sj < gj.length - 0.5) & (np.abs((t * tj).sum(1)) > 0.85 * np.hypot(*t.T) * np.hypot(*tj.T))
        if not hit.any() or (not ROADS[k][9] and ll > 80 and hit.mean() > 0.7): continue  # all along a long road: two carriageways drawn close, not a merge
        iv = []
        for i in np.flatnonzero(hit):
            a, b = max(0.0, float(sd[i]) - 3.5), min(ll, float(sd[i]) + 3.5)
            if iv and a <= iv[-1][1] + 4: iv[-1][1] = b
            else: iv.append([a, b])
        MERGE[k] = iv; tot += sum(b - a for a, b in iv); al = sorted(list(PLAIN.get(k, ())) + [list(x) for x in iv]); out = [list(al[0])]
        for a, b in al[1:]:
            if a <= out[-1][1] + 4: out[-1][1] = max(out[-1][1], b)
            else: out.append([a, b])
        PLAIN[k] = out
    return tot
_mm = _merges(); log('roads left bare where they run into a wider one:', len(MERGE), 'roads,', round(_mm), 'm')
# Painted pedestrian crossings, from the map's own crossing points: XW lists, for each street, the stretches along it (in
# metres) that carry the bars. They are a flag on the road strip itself, not a patch laid over it, so the traffic drawn
# in that strip still runs across them.
XW = {}
def _crossings():
    f = GEO + '/osm/marks.pkl'
    if not os.path.exists(f): return 0
    n = 0
    for x, y, _ in pickle.load(open(f, 'rb'))['crossing']:
        pt = shapely.points(x, y); ks = [int(k) for k in rd_tree.query(pt.buffer(0.4), predicate='intersects') if ROADS[k][1] <= 5 and not ROADS[k][4]]
        if not ks or len(ks) > 2: continue  # three streets at one point is a junction's middle, not a crossing
        for k in ks:
            ll = float(RS[k][0][-1]); sx = float(shapely.line_locate_point(ROADS[k][0], pt))
            if len(ks) == 2 and 1.5 < sx < ll - 1.5: break  # two streets crossing here, rather than one street in two pieces
        else:
            # where the street is in two pieces that meet at the crossing, the whole of it goes on one of them: the two
            # differ in width and centre, and half the bars on each reads as two crossings. The piece that is not under
            # a junction is preferred, since a crossing lies outside the junction's box.
            def cand(k):
                ll = float(RS[k][0][-1]); sx = float(shapely.line_locate_point(ROADS[k][0], pt))
                if len(ks) == 1: a, b = max(0.0, sx - 1.5), min(ll, sx + 1.5)
                else: a, b = (0.0, min(ll, 3.0)) if sx < ll / 2 else (max(0.0, ll - 3.0), ll)
                m = (a + b) / 2; return (any(p0 <= m <= p1 for p0, p1 in PLAIN.get(k, ())), -(b - a)), k, a, b
            _, k, a, b = min(cand(k) for k in ks)
            if b - a > 1.0: XW.setdefault(k, []).append((a, b)); n += 1
    return n
log('painted crossings', _crossings(), 'on', len(XW), 'streets')
def xsplit(k, c, s):
    """A stretch of road k (points c at distances s) cut where its painted crossings begin and end. Yields (points,
    distances, crossing or not, first piece, last piece)."""
    iv = XW.get(k)
    if not iv: yield c, s, False, True, True; return
    cuts = sorted({float(x) for ab in iv for x in ab if s[0] + 0.05 < x < s[-1] - 0.05}); on = lambda m: any(a <= m <= b for a, b in iv)
    if not cuts: yield c, s, on((s[0] + s[-1]) / 2), True, True; return
    add = np.column_stack([np.interp(cuts, s, c[:, 0]), np.interp(cuts, s, c[:, 1])])
    sa = np.concatenate([s, cuts]); o = np.argsort(sa, kind='stable'); c, s = np.vstack([c, add])[o], sa[o]
    ed = [float(s[0])] + cuts + [float(s[-1])]
    for q in range(len(ed) - 1):
        m = (s >= ed[q] - 1e-9) & (s <= ed[q + 1] + 1e-9)
        if m.sum() >= 2: yield c[m], s[m], on((ed[q] + ed[q + 1]) / 2), q == 0, q == len(ed) - 2
def merging(k, s):
    """True where the middle of a stretch of road k (distances s along it) lies in one of its MERGE stretches."""
    m = (float(s[0]) + float(s[-1])) / 2; return any(a <= m <= b for a, b in MERGE.get(k, ()))
log('junctions', len(PLAIN), 'tapers', len(TAPER), 'level overpasses', len(CROSSINGS))

# Bridge deck profiles (no LiDAR height-above-ground needed). A deck runs straight from the land at one abutment to the
# land at the other, with a gentle arch, instead of following the ground beneath it: over a rail yard or a cut the ground
# dips and bumps, and a deck that copied it came out wavy. Bridge pieces that meet end to end are one bridge, so a joint
# between them takes its height from the abutments and not from the ground under the middle of the span.
GRADE = 0.07  # the steepest a deck is believed to climb
def profiles(items):
    """items: {key: (line, class, width, layer)} -> {key: [distance along, points, deck height]}"""
    geo, at = {}, collections.defaultdict(list)
    for key, (g, cl, w, ly) in items.items():
        ll = g.length; m = max(2, int(math.ceil(ll / 8)) + 1); sd = np.linspace(0, ll, m)
        p = shapely.get_coordinates(shapely.line_interpolate_point(g, sd)); ends = (tuple(np.round(p[0], 1)), tuple(np.round(p[-1], 1)))
        geo[key] = (sd, p, height(p[:, 0], p[:, 1]), ends, ll, cl)
        for e in ends: at[e].append(key)
    comp = {}
    def root(k):
        while comp.setdefault(k, k) != k: comp[k] = comp[comp[k]]; k = comp[k]
        return k
    for keys in at.values():
        for k in keys[1:]: comp[root(k)] = root(keys[0])
    groups = collections.defaultdict(list)
    for key in geo: groups[root(key)].append(key)
    lid = lidar_decks(items, geo) if HAG is not None else {}
    out = {}; plan = []
    for keys in groups.values():
        nodes = {e for k in keys for e in geo[k][3]}; abut = [e for e in nodes if len(at[e]) == 1]
        # a path under trees reads as the treetops, so it keeps the estimate below
        seen = lid and all(k in lid for k in keys) and not (min(geo[k][5] for k in keys) > 5 and hidden([geo[k][1] for k in keys], max(items[k][2] for k in keys), sum(geo[k][4] for k in keys)))
        plan.append((keys, nodes, abut, bool(seen)))
    # Measured structures are worked out twice. The first pass, with nothing lifted, shows which of them stand clear of the
    # land; the roads that lead to those keep their surveyed height (lift_at), and the second pass ties the decks to them.
    for keys, nodes, abut, seen in plan:
        if seen: measured_group(keys, geo, at, abut, lid, out)
    ends = [e for keys, nodes, abut, seen in plan if seen and min(geo[k][5] for k in keys) <= 5 and (max(float(np.max(out[k][2] - geo[k][2])) for k in keys) > 2.5 or any(k in APP['over'] for k in keys)) for e in abut]
    if ends: APP['tree'] = cKDTree(np.array(ends))
    for keys, nodes, abut, seen in plan:
        if seen: measured_group(keys, geo, at, abut, lid, out); continue
        lift = min(3.8 if min(geo[k][5] for k in keys) <= 2 else 2.2, max(0.8, sum(geo[k][4] for k in keys) * 0.04))
        hn = {}; tn = {}
        for k in keys: tn[geo[k][3][0]] = geo[k][1][1] - geo[k][1][0]; tn[geo[k][3][1]] = geo[k][1][-1] - geo[k][1][-2]
        for e in nodes:
            ground = float(height(e[0], e[1])) + (float(lift_at(e[0], e[1], tn[e])[0]) if e in abut and min(geo[k][5] for k in keys) <= 5 else 0.0)  # the road it meets there
            if e in abut or len(abut) < 2: hn[e] = ground; continue
            d = sorted((max(math.hypot(e[0] - q[0], e[1] - q[1]), 1.0), float(height(q[0], q[1]))) for q in abut)
            base = sum(h / dd for dd, h in d) / sum(1 / dd for dd, _ in d)
            hn[e] = base + lift * math.sin(math.pi * d[0][0] / (d[0][0] + d[1][0]))
        for k in keys:
            sd, p, z, (e0, e1), ll, cl = geo[k]; u = sd / max(ll, 1e-6)
            deck = hn[e0] + (hn[e1] - hn[e0]) * u
            if len(keys) == 1: deck = deck + np.sin(u * math.pi) * lift
            # the deck leaves the land gently at an abutment, so there is no step where the road becomes a bridge
            near = np.minimum(sd if e0 in abut else np.inf, (ll - sd) if e1 in abut else np.inf)
            out[k] = [sd, p, np.maximum(z + 0.1 + 0.5 * np.clip(near / 15.0, 0, 1), deck)]
    if HAG is None: return out
    level_decks(out, items)
    # Last, every road deck ends at exactly the height of the road it meets on the land, whatever was done to it above
    # (an estimate, a measurement eased over a span shorter than the easing, a levelling against its neighbour).
    for k, (sd, p, z) in out.items():
        e0, e1 = geo[k][3]; ll = max(float(geo[k][4]), 1e-6)
        if geo[k][5] > 5 or len(p) < 2: continue
        for e, i, t, near in ((e0, 0, p[1] - p[0], sd), (e1, -1, p[-1] - p[-2], ll - sd)):
            if len(at[e]) != 1: continue
            da = float(height(e[0], e[1])) + float(lift_at(e[0], e[1], t)[0]) + 0.1 - float(z[i])
            if abs(da) > 0.03: z += da * np.clip(1 - near / min(ll, max(20.0, abs(da) / 0.04)), 0, 1)
    return out

def lidar_decks(items, geo):
    """{key: (measured deck height at each point, roughness)}. A deck that passes under a higher one does not read that one's height."""
    keys = list(geo); tree = STRtree([items[k][0] for k in keys]); lay = [items[k][3] for k in keys]; under = collections.defaultdict(list)
    for i, j in tree.query([items[k][0] for k in keys], predicate='dwithin', distance=20.0).T:
        if lay[j] > lay[i]: under[int(i)].append(int(j))
    lid = {}
    for i, k in enumerate(keys):
        sd, p, z, ends, ll, cl = geo[k]; h, rough = top_along(p, items[k][2])
        for j in under[i]: h[shapely.distance(shapely.points(p), items[keys[j]][0]) < items[keys[j]][2] / 2 + 2.5] = np.nan
        ok = np.isfinite(h)
        if not ok.any(): continue
        h[~ok] = np.interp(sd[~ok], sd[ok], h[ok])
        h = ndimage.median_filter(h, size=9, mode='nearest') if len(h) > 4 else np.full(len(h), float(np.median(h)))
        lid[k] = (h, rough)
    return lid

def measured_group(keys, geo, at, abut, lid, out):
    """Decks of one connected structure at their measured heights, meeting the drawn land where they leave it."""
    adj = collections.defaultdict(list)
    for k in keys:
        e0, e1 = geo[k][3]; adj[e0].append((e1, geo[k][4])); adj[e1].append((e0, geo[k][4]))
    def spread(start):  # {node: cost}, cheapest first, from {node: starting cost}
        best, heap = dict(start), [(c, e) for e, c in start.items()]; heapq.heapify(heap)
        while heap:
            c, e = heapq.heappop(heap)
            if c > best.get(e, np.inf): continue
            for f, ll in adj[e]:
                if c + ll < best.get(f, np.inf): best[f] = c + ll; heapq.heappush(heap, (c + ll, f))
        return best
    road = min(geo[k][5] for k in keys) <= 5; rough = float(np.median([lid[k][1] for k in keys]))
    # Everything that fools the reading reads high: tree crowns, trusses, gantries, lorries. So the deck is taken as the
    # highest surface under the readings that nowhere climbs faster than GRADE. Roads always, and paths whose reading is
    # ragged, also start within a metre of the true land at each end; a smooth path deck (a footbridge reached by
    # stairs) is believed as it reads.
    raw, v, tan = {}, {}, {}  # tan: the direction of the structure at each node
    for k in keys:
        sd, p, z, (e0, e1), ll, cl = geo[k]; h = np.clip(lid[k][0], z - 2.0, z + 70.0); d = np.diff(sd) * GRADE
        for i in range(1, len(h)): h[i] = min(h[i], h[i - 1] + d[i - 1])
        for i in range(len(h) - 2, -1, -1): h[i] = min(h[i], h[i + 1] + d[i])
        raw[k] = h; v[e0] = min(v.get(e0, np.inf), float(h[0])); v[e1] = min(v.get(e1, np.inf), float(h[-1])); tan[e0] = p[1] - p[0]; tan[e1] = p[-1] - p[-2]
    if abut and (road or rough > 1.0):
        for e in abut: v[e] = min(v[e], max(float(true_along(e[0], e[1], tan[e])[0]), float(height(e[0], e[1]))) + 1.0)
    v = {e: c * GRADE for e, c in spread({e: c / GRADE for e, c in v.items()}).items()}
    # where a deck leaves the land it meets the drawn land; a path deck left well up in the air (stairs, a building) stays there
    base = {e: float(height(e[0], e[1])) + (float(lift_at(e[0], e[1], tan[e])[0]) if road else 0.0) for e in abut}  # the road it meets there
    tied = {e for e in abut if road or v[e] - base[e] < 2.5}
    fix = []  # (distances over the structure from a tied end, how far the deck is from the drawn land there, the run it eases out over)
    for e in tied:
        da = base[e] + 0.1 - v[e]
        if abs(da) > 0.05: fix.append((spread({e: 0.0}), da, max(20.0, abs(da) / 0.04)))
    for k in keys:
        sd, p, z, (e0, e1), ll, cl = geo[k]; h = np.minimum(raw[k], np.minimum(v[e0] + GRADE * sd, v[e1] + GRADE * (ll - sd)))
        for dist, da, run in fix: h = h + da * np.clip(1 - np.minimum(dist[e0] + sd, dist[e1] + ll - sd) / run, 0, 1)
        if len(h) > 5: h0, h1 = h[0], h[-1]; h = ndimage.gaussian_filter1d(h, 1.6, mode='nearest'); h[0], h[-1] = h0, h1
        near = np.minimum(sd if e0 in tied else np.inf, (ll - sd) if e1 in tied else np.inf)
        out[k] = [sd, p, np.maximum(z + 0.1 + 0.5 * np.clip(near / 15.0, 0, 1), h)]

def carve():
    """Where a measured bridge crosses a road or railway that the drawn land carries too high to pass under it, the land is cut
    down to the true ground along that way, wide enough for the grid to hold it. The roads that lead to the bridge keep their
    height by lift_at(). Returns how many crossings were cut."""
    if HAG is None: return 0
    und = [(r[0], float(r[3])) for r in ROADS if not r[4] and r[1] <= 5 and r[0].geom_type == 'LineString' and r[0].length > 1] + [(r[0], 4.0) for r in RAILS if not r[2] and not r[3] and r[0].geom_type == 'LineString' and r[0].length > 1]
    over = [(r[0], float(r[3]), ('r', i)) for i, r in enumerate(ROADS) if r[4] and r[1] <= 5 and r[0].geom_type == 'LineString' and r[0].length > 1] + [(r[0], 3.6, ('t', i)) for i, r in enumerate(RAILS) if r[2] and r[0].geom_type == 'LineString' and r[0].length > 1]
    if not und or not over: return 0
    ut = STRtree([u[0] for u in und]); cuts = []; gxv = GX0 + np.arange(GW) * CELL; gnv = GN0 + np.arange(GH) * CELL
    def true(q): return ndimage.map_coordinates(DTM10, [(N_END - q[:, 1]) / 10 - .5, (q[:, 0] - GX0) / 10 - .5], order=1, mode='nearest')
    for g, w, key in over:
        for j in ut.query(g, predicate='crosses'):
            for x in shapely.get_coordinates(shapely.intersection(g, und[j][0]))[:, :2]:
                pt = shapely.points(x); s = float(shapely.line_locate_point(g, pt)); q = shapely.get_coordinates(shapely.line_interpolate_point(g, np.clip(s + np.array([-6., -3, 0, 3, 6]), 0, g.length)))
                with np.errstate(all='ignore'), warnings.catch_warnings(): warnings.simplefilter('ignore'); t = float(np.nanmedian(top(q[:, 0], q[:, 1])))
                if not np.isfinite(t): continue
                su = float(shapely.line_locate_point(und[j][0], pt)); u = max(1.15, float(true(shapely.get_coordinates(shapely.line_interpolate_point(und[j][0], np.clip(su + np.array([-8., 0, 8]), 0, und[j][0].length)))).min())); zl = float(height(x[0], x[1]))
                if t - u >= 3.5: APP['over'].add(key)
                if t - u >= 3.5 and t - zl < 4.2 and zl - u >= 0.6: cuts.append((und[j][0], su, x, w, u, und[j][1]))
    for line, su, x, w, u, uw in cuts:
        i0, i1 = np.searchsorted(gxv, [x[0] - 120, x[0] + 120]); j0, j1 = np.searchsorted(gnv, [x[1] - 120, x[1] + 120])
        if i1 <= i0 or j1 <= j0: continue
        xx, nn = np.meshgrid(gxv[i0:i1], gnv[j0:j1]); pts = shapely.points(xx.ravel(), nn.ravel()); dp = shapely.distance(line, pts); da = np.abs(shapely.line_locate_point(line, pts) - su)
        tgt = (u + 0.3 * np.maximum(0, dp - 20) + 0.08 * np.maximum(0, da - (w / 2 + 22))).reshape(xx.shape)
        # beside the way itself the cut gives way to the surveyed ground, so the bank a bridge stands on, and the street
        # along its top, are not dug out with it (a rail yard is many ways side by side, each of which would widen the hole)
        P = np.column_stack([xx.ravel(), nn.ravel()]); own = np.min([true(P + o) for o in ((0, 0), (8, 0), (-8, 0), (0, 8), (0, -8))], axis=0).reshape(xx.shape) - 0.3
        dpr = dp.reshape(xx.shape); near = uw / 2 + 6; tgt = np.maximum(tgt, u + (own - u) * np.clip((dpr - near) / max(20 - near, 1.0), 0, 1))
        HG[j0:j1, i0:i1] = np.minimum(HG[j0:j1, i0:i1], np.round(np.maximum(tgt, 1.15) * Q) / Q)
    return len(cuts)
def bank():
    """The drawn land is a 31 m grid, so where a bridge leaves a bank for a cut or a yard the slope between two grid points
    runs back under the street along the top of the bank and the bridge end hangs over a hollow. Grid points beside a road
    bridge's end take the highest surveyed ground within 20 m, which moves that slope out into the gap; carve() then
    reopens whatever passes under. Returns how many grid points were raised."""
    if HAG is None: return 0
    cnt = collections.Counter()
    for r in ROADS:
        if r[4] and r[1] <= 5 and r[0].geom_type == 'LineString' and r[0].length > 1:
            c = shapely.get_coordinates(r[0])[:, :2]; cnt[tuple(np.round(c[0], 1))] += 1; cnt[tuple(np.round(c[-1], 1))] += 1
    ab = np.array([e for e, n in cnt.items() if n == 1])
    if not len(ab): return 0
    gxv = GX0 + np.arange(GW) * CELL; gnv = GN0 + np.arange(GH) * CELL; xx, nn = np.meshgrid(gxv, gnv)
    m = cKDTree(ab).query(np.column_stack([xx.ravel(), nn.ravel()]), distance_upper_bound=40.0)[0].reshape(xx.shape) < 40.0
    P = np.column_stack([xx[m], nn[m]]); offs = [(0, 0)] + [(d * math.cos(a), d * math.sin(a)) for d in (10.0, 20.0) for a in np.arange(8) * math.pi / 4]
    hi = np.max([ndimage.map_coordinates(DTM10, [(N_END - (P[:, 1] + o[1])) / 10 - .5, ((P[:, 0] + o[0]) - GX0) / 10 - .5], order=1, mode='nearest') for o in offs], axis=0)
    new = np.maximum(HG[m], np.round(hi * Q) / Q); n = int((new > HG[m] + 0.2).sum()); HG[m] = new
    return n
def level_streets():
    """Press the drawn land to the streets. Each street gets a height line of its own: the surveyed ground along its middle,
    smoothed over about 30 m so it has no bumps. Grid points on the street and within 7 m of its edge take that height (the
    grid is too coarse to hold less), and it fades back into the land over the next 12 m. So a street on a hillside is level from kerb to kerb, as a built street is, instead of
    tilting with the slope, and it rides smoothly along its length. Bridges are left out. Returns the grid points moved."""
    if not BAKE.get('levelStreets'): return 0  # a city asks for it in bake.json
    X, Z, HWD, NR = [], [], [], []
    for g, cl, mat, w, br, lyr, one, nl, name, link, lit in ROADS:
        if cl > 5 or br or g.geom_type != 'LineString' or g.length < 12: continue
        sd = np.linspace(0, g.length, max(3, int(g.length / 4) + 1)); p = shapely.get_coordinates(shapely.line_interpolate_point(g, sd))
        z = ndimage.map_coordinates(land10, [(N_END - p[:, 1]) / 10 - .5, (p[:, 0] - GX0) / 10 - .5], order=1, mode='nearest')
        if len(z) > 4: z = ndimage.gaussian_filter1d(z, 15.0 / max(float(sd[1] - sd[0]), 0.5), mode='nearest')
        t = np.gradient(p, axis=0); t /= np.hypot(t[:, 0], t[:, 1])[:, None] + 1e-9
        X.append(p); Z.append(z); HWD.append(np.full(len(p), w / 2 + 7.0)); NR.append(np.column_stack([-t[:, 1], t[:, 0]]))
    if not X: return 0
    X = np.concatenate(X); Z = np.concatenate(Z); HWD = np.concatenate(HWD); NR = np.concatenate(NR); tree = cKDTree(X); REACH = 36.0
    tilt = lambda: float(np.abs(height(X[::7, 0] + NR[::7, 0] * 4, X[::7, 1] + NR[::7, 1] * 4) - height(X[::7, 0] - NR[::7, 0] * 4, X[::7, 1] - NR[::7, 1] * 4)).mean()); t0_ = tilt()
    i0, i1 = np.searchsorted(gx, [X[:, 0].min() - REACH, X[:, 0].max() + REACH]); j0, j1 = np.searchsorted(gn, [X[:, 1].min() - REACH, X[:, 1].max() + REACH]); moved = 0
    for ja in range(j0, j1, 256):  # in bands, to keep the memory small
        jb = min(ja + 256, j1); xx, nn = np.meshgrid(gx[i0:i1], gn[ja:jb]); q = np.column_stack([xx.ravel(), nn.ravel()])
        d, k = tree.query(q, k=6, distance_upper_bound=REACH); ok = np.isfinite(d); k = np.where(ok, k, 0)
        # how firmly each street point nearby holds this grid point: fully on and just beside the street, fading out over the next 12 m
        hold = np.where(ok, np.clip(1 - (d - HWD[k]) / 12.0, 0, 1), 0.0); wt = hold / np.maximum(d, 1.0) ** 2
        tot = wt.sum(axis=1); m = tot > 0
        if not m.any(): continue
        tgt = (wt * Z[k]).sum(axis=1)[m] / tot[m]; f = hold.max(axis=1)[m]
        blk = HG[ja:jb, i0:i1].ravel(); new = np.maximum(np.round((blk[m] + f * (tgt - blk[m])) * Q) / Q, 1.15)
        moved += int((np.abs(new - blk[m]) > 0.05).sum()); blk[m] = new; HG[ja:jb, i0:i1] = blk.reshape(xx.shape)
    log('streets tilt side to side over 8 m by', round(t0_, 2), 'm on average before,', round(tilt(), 2), 'm after')
    return moved
log('land pressed to the streets at', level_streets(), 'grid points')
log('land raised at bridge ends:', bank(), 'grid points')
log('land cut under bridges at', carve(), 'crossings')
PROF = profiles({**{('r', i): (r[0], r[1], float(r[3]), r[5] if r[5] > 0 else 1) for i, r in enumerate(ROADS) if r[4]}, **{('t', i): (r[0], 2, 3.6, 1) for i, r in enumerate(RAILS) if r[2]}})
log('bridges', sum(1 for k in PROF if k[0] == 'r'), sum(1 for k in PROF if k[0] == 't'), 'heights measured' if HAG is not None else 'heights estimated')
# A footway mapped as a bridge of its own close beside a road bridge is that bridge's pavement, and the road deck is drawn
# with one. Drawn as well, it is a second slab hanging in the air beside the bridge, so those are left out.
BESIDE = set()
_dk = [k for k, r in enumerate(ROADS) if r[4] and r[1] <= 5 and ('r', k) in PROF]
if _dk:
    _dt = STRtree([ROADS[k][0] for k in _dk])
    for k, r in enumerate(ROADS):
        if not r[4] or r[1] < 7 or ('r', k) not in PROF: continue
        _s, _p, _z = PROF[('r', k)]; _pts = shapely.points(_p); _hit = np.zeros(len(_p), bool)
        for j in _dt.query(r[0], predicate='dwithin', distance=14.0):
            j = _dk[int(j)]; _sj, _pj, _zj = PROF[('r', j)]
            _hit |= (shapely.distance(ROADS[j][0], _pts) < ROADS[j][3] / 2 + 7.0) & (np.abs(np.interp(shapely.line_locate_point(ROADS[j][0], _pts), _sj, _zj) - _z) < 2.5)
        if _hit.mean() > 0.7: BESIDE.add(k)
    log('footway bridges left out beside a road bridge:', len(BESIDE))

# ------------------------------------------------------------------ mesh helpers
class Mesh:
    def __init__(s): s.v = []; s.a = []; s.i = []; s.n = 0
    def add(s, xyz, attr, idx):
        s.v.append(xyz); s.a.append(attr); s.i.append(np.asarray(idx, 'i8').reshape(-1) + s.n); s.n += len(xyz)
    def arrays(s, ox, on):
        if not s.n: return None
        v = np.concatenate(s.v); a = np.concatenate(s.a); i = np.concatenate(s.i).astype('u4')
        p = np.empty((len(v), 4), 'i2'); p[:, 0] = np.clip(np.round((v[:, 0] - ox) * Q), -32767, 32767); p[:, 1] = np.clip(np.round(v[:, 2] * Q), -32767, 32767)
        p[:, 2] = np.clip(np.round(-(v[:, 1] - on) * Q), -32767, 32767); p[:, 3] = np.clip(v[:, 3], -32767, 32767)
        return p, a.astype('u1'), i
def write(path, head, secs):
    body = b''; tab = {}
    for k, a in secs.items():
        if a is None: continue
        b = np.ascontiguousarray(a).tobytes(); tab[k] = [len(body), a.size, a.dtype.str[1:], int(a.shape[-1]) if a.ndim > 1 else 1]; body += b + b'\0' * (-len(b) % 4)
    h = json.dumps({**head, 's': tab}, separators=(',', ':'), ensure_ascii=True).encode(); h += b' ' * (-len(h) % 4)
    d = struct.pack('<4sI', b'LBT1', len(h)) + h + body
    with open(path + '.gz', 'wb') as f: f.write(gzip.compress(d, 6))
def secs(prefix, mesh, ox, on):
    r = mesh.arrays(ox, on)
    if r is None: return {}
    p, a, i = r
    if len(p) < 65536: i = i.astype('u2')
    return {prefix + 'p': p, prefix + 'a': a, prefix + 'i': i}
def tri_poly(p):
    ext = np.asarray(p.exterior.coords)[:-1, :2]; rings = [ext] + [np.asarray(r.coords)[:-1, :2] for r in p.interiors]
    v = np.concatenate(rings); e = np.cumsum([len(r) for r in rings]).astype('u4')
    return v, earcut.triangulate_float64(v, e).reshape(-1, 3)
def polys(g):
    if g is None or g.is_empty: return
    for p in shapely.get_parts(g):
        if p.geom_type == 'Polygon' and p.area > 0.05: yield p
        elif p.geom_type == 'GeometryCollection': yield from polys(p)
def grid_cells(x0, n0, size, k):
    s = size / k; i, j = np.meshgrid(np.arange(k), np.arange(k)); i, j = i.ravel(), j.ravel()
    return shapely.box(x0 + i * s, n0 + j * s, x0 + (i + 1) * s, n0 + (j + 1) * s)
def drape(mesh, g, cells, ctree, mat, hf, rnd=0):
    for p in polys(g):
        hit = ctree.query(p, predicate='intersects')
        if not len(hit): continue
        shapely.prepare(p)
        full = shapely.contains_properly(p, cells[hit])
        for c in hit[full]:
            v = shapely.get_coordinates(cells[c])[:4]; z = hf(v[:, 0], v[:, 1])
            mesh.add(np.column_stack([v, z, np.zeros(4)]), np.tile([mat, 128, 0, rnd], (4, 1)), [0, 1, 2, 0, 2, 3])
        for q in shapely.intersection(p, cells[hit[~full]]):
            for r in polys(q):
                try: v, t = tri_poly(r)
                except Exception: continue
                if not len(t): continue
                A = v[t]; cr = (A[:, 1, 0] - A[:, 0, 0]) * (A[:, 2, 1] - A[:, 0, 1]) - (A[:, 1, 1] - A[:, 0, 1]) * (A[:, 2, 0] - A[:, 0, 0])
                t = np.where((cr < 0)[:, None], t[:, ::-1], t)
                mesh.add(np.column_stack([v, hf(v[:, 0], v[:, 1]), np.zeros(len(v))]), np.tile([mat, 128, 0, rnd], (len(v), 1)), t)
LAY = 0.06   # a strip laid on the land rides this far above it, one step of the stored heights
STEP = 12    # and takes the land's height this often along its length
def densify(c, step):
    d = np.hypot(*np.diff(c, axis=0).T); n = np.maximum(1, np.ceil(d / step).astype(int)); out = [c[0]]
    for k in range(len(d)):
        for j in range(1, n[k] + 1): out.append(c[k] + (c[k + 1] - c[k]) * (j / n[k]))
    return np.asarray(out)
def ribbon(mesh, c, w, mat, z, info=0, cap=True, along0=0.0, skirt=0.0, skmat=None, lay=False, lift=None, hug=None, level=None, hole=None, gap=None):
    """w is one width or a width for each point; cap is True, False or (at the start, at the end).
    info: lanes in the low four bits, 16 one way, 32 a ramp, 64 no lane markings (the strip lies under a junction).
    lay: the strip lies on the land, so each edge takes the land's own height there; a strip that is level across
    its width sinks into any ground that slopes across it and the land then shows through its uphill edge.
    lift: with lay, how far above the land the strip stands at each point (a road on a bank the drawn land does not show);
    walls then run from its edges down to the land. level: with lift, the height the raised strip is given, the same
    across its width (see level_of), so that a road and the pavement under it are two parallel sheets and neither cuts
    through the other; where the lift fades out the strip eases back to lying on the land. hug: for a deck, 0 to 1 at each point, how far it takes the land's
    slope across it, so that a deck low over the land meets the road laid on that land without a step.
    hole: a shape cut out of the strip's top (see others()); gap: a shape inside which the strip gets no side walls or
    parapets, so that none stands across the mouth of a street that joins it."""
    if len(c) < 2: return
    w = np.array(np.broadcast_to(np.asarray(w, float), (len(c),))); z = np.asarray(z, float)
    d = np.diff(c, axis=0); ln = np.hypot(d[:, 0], d[:, 1]); ok = ln > 0.02
    if not ok.all():
        keep = np.concatenate([[True], ok]); c, z, w = c[keep], z[keep], w[keep]
        if lift is not None: lift = np.asarray(lift, float)[keep]
        if level is not None: level = np.asarray(level, float)[keep]
        if hug is not None: hug = np.asarray(hug, float)[keep]
        if len(c) < 2: return
        d = np.diff(c, axis=0); ln = np.hypot(d[:, 0], d[:, 1])
    u = d / ln[:, None]; nrm = np.column_stack([-u[:, 1], u[:, 0]]); a = np.vstack([nrm[:1], nrm]); b = np.vstack([nrm, nrm[-1:]])
    m = a + b; ml = np.hypot(m[:, 0], m[:, 1]); m = np.where(ml[:, None] < 0.3, b, m / np.maximum(ml, 1e-6)[:, None])
    k = np.clip(1 / np.maximum((m * b).sum(1), 0.5), 1, 1.8)[:, None]; hw = (w / 2)[:, None]
    l, r = c + m * hw * k, c - m * hw * k; s = along0 + np.concatenate([[0], np.cumsum(ln)]); sv = np.mod(s, 8000) * 4
    if s[-1] - s[0] < 8000 and sv[-1] < sv[0]: sv = s * 4 - (s[0] // 8000) * 32000
    N = len(c); w8 = np.minimum(255, np.round(w * 4))
    v = np.empty((2 * N, 4)); v[0::2, :2] = l; v[1::2, :2] = r; v[0::2, 2] = v[1::2, 2] = z; v[0::2, 3] = v[1::2, 3] = sv
    if lay:
        # lifted by as much as the land rises above the strip anywhere across it, at each point and half way to the next
        zl, zr = surface(l[:, 0], l[:, 1]), surface(r[:, 0], r[:, 1]); up = np.zeros(N)
        for f in (.25, .5, .75): q = l + (r - l) * f; up = np.maximum(up, surface(q[:, 0], q[:, 1]) - (zl + (zr - zl) * f))
        lm, rm, zlm, zrm = (l[:-1] + l[1:]) / 2, (r[:-1] + r[1:]) / 2, (zl[:-1] + zl[1:]) / 2, (zr[:-1] + zr[1:]) / 2; um = np.zeros(N - 1)
        for f in (0, .25, .5, .75, 1): q = lm + (rm - lm) * f; um = np.maximum(um, surface(q[:, 0], q[:, 1]) - (zlm + (zrm - zlm) * f))
        up[:-1] = np.maximum(up[:-1], um); up[1:] = np.maximum(up[1:], um); up = np.minimum(up, 1.5) + LAY
        if lift is not None: up = up + lift
        v[0::2, 2] = zl + up; v[1::2, 2] = zr + up
        if level is not None:
            f = np.clip(np.asarray(lift, float) / 0.5, 0, 1); v[0::2, 2] += (level - v[0::2, 2]) * f; v[1::2, 2] += (level - v[1::2, 2]) * f
    bank = np.zeros(N)
    if hug is not None and not lay: bank = np.clip((surface(l[:, 0], l[:, 1]) - surface(r[:, 0], r[:, 1])) / 2, -1.5, 1.5) * hug; v[0::2, 2] = z + bank; v[1::2, 2] = z - bank
    at = np.empty((2 * N, 4)); at[:, 0] = mat; at[0::2, 1] = 0; at[1::2, 1] = 255; at[0::2, 2] = at[1::2, 2] = w8; at[:, 3] = info
    i = np.arange(N - 1) * 2; idx = np.column_stack([i + 1, i + 3, i, i, i + 3, i + 2])
    if hole is None or hole.is_empty: mesh.add(v, at, idx)
    else:
        sp = shapely.polygons(np.vstack([l, r[::-1], l[:1]])); sp = sp if sp.is_valid else sp.buffer(0); line = shapely.linestrings(c); cum = s - s[0]
        for q in polys(shapely.difference(sp, hole)):
            try: V2, T = tri_poly(q)
            except Exception: continue
            if not len(T): continue
            A = V2[T]; cr = (A[:, 1, 0] - A[:, 0, 0]) * (A[:, 2, 1] - A[:, 0, 1]) - (A[:, 1, 1] - A[:, 0, 1]) * (A[:, 2, 0] - A[:, 0, 0]); T = np.where((cr < 0)[:, None], T[:, ::-1], T)
            sd = shapely.line_locate_point(line, shapely.points(V2)); ii = np.clip(np.searchsorted(cum, sd, 'right') - 1, 0, N - 2); rel = V2 - c[ii]
            wq = np.interp(sd, cum, w); t = np.clip(0.5 - (rel[:, 0] * nrm[ii, 0] + rel[:, 1] * nrm[ii, 1]) / np.maximum(wq, 0.1), 0, 1)  # 0 at the left edge, 1 at the right
            zq = np.interp(sd, cum, v[0::2, 2]) * (1 - t) + np.interp(sd, cum, v[1::2, 2]) * t
            mesh.add(np.column_stack([V2, zq, np.interp(sd, cum, sv)]), np.column_stack([np.full(len(V2), mat), np.round(t * 255), np.minimum(255, np.round(wq * 4)), np.full(len(V2), info)]), T)
    open_ = lambda side: np.ones(N - 1, bool) if gap is None or gap.is_empty else ~shapely.contains_xy(gap, (side[:-1, 0] + side[1:, 0]) / 2, (side[:-1, 1] + side[1:, 1]) / 2)
    caps = cap if isinstance(cap, tuple) else (cap, cap)
    for e, sg, on in ((0, -1, caps[0]), (N - 1, 1, caps[1])):
        if not on: continue
        dirv = u[0 if e == 0 else -1] * sg; nv = np.array([-dirv[1], dirv[0]]); th = np.linspace(0, math.pi, 9)
        pts = c[e] + w[e] / 2 * (np.outer(np.cos(th), nv) * -1 + np.outer(np.sin(th), dirv)); V = np.column_stack([pts, (np.full(9, (v[2 * e, 2] + v[2 * e + 1, 2]) / 2) if lift is not None else surface(pts[:, 0], pts[:, 1]) + up[e]) if lay else np.full(9, z[e]), sv[e] + sg * np.sin(th) * w[e] * 2])  # the cap carries the distance along on past the end, so the strip's lamp light runs into it
        ac = np.tile([mat, 128, w8[e], info], (9, 1)); ac[:, 1] = np.clip(127.5 - 127.5 * np.cos(th) * 1, 0, 255)
        mesh.add(V, ac, [j for q in range(1, 8) for j in (0, q, q + 1)])
    if lay and lift is not None:
        for side, zs, sg, zt in ((l, zl, 1, v[0::2, 2]), (r, zr, -1, v[1::2, 2])):
            V = np.empty((2 * N, 4)); V[0::2, :2] = V[1::2, :2] = side; V[0::2, 2] = zt; V[1::2, 2] = np.minimum(zs, zt) - 0.3; V[:, 3] = 0
            A = np.tile([MAT['deckside'], 128, 0, 0], (2 * N, 1)); j = np.arange(N - 1) * 2
            I = np.column_stack([j, j + 1, j + 2, j + 1, j + 3, j + 2]) if sg > 0 else np.column_stack([j, j + 2, j + 1, j + 1, j + 2, j + 3]); mesh.add(V, A, I[open_(side)])
    if skirt:
        for side, sg in ((l, 1), (r, -1)):
            V = np.empty((2 * N, 4)); V[0::2, :2] = V[1::2, :2] = side; V[0::2, 2] = z + sg * bank + (0.75 if skmat is not None else 0); V[1::2, 2] = z - skirt; V[:, 3] = 0
            A = np.tile([skmat if skmat is not None else MAT['deckside'], 128, 0, 0], (2 * N, 1)); j = np.arange(N - 1) * 2
            I = np.column_stack([j, j + 1, j + 2, j + 1, j + 3, j + 2]) if sg > 0 else np.column_stack([j, j + 2, j + 1, j + 1, j + 2, j + 3]); mesh.add(V, A, I[open_(side)])
        V = np.empty((2 * N, 4)); V[0::2, :2] = l; V[1::2, :2] = r; V[0::2, 2] = V[1::2, 2] = z - skirt; V[:, 3] = 0
        mesh.add(V, np.tile([MAT['deckside'], 128, 0, 0], (2 * N, 1)), np.column_stack([i, i + 3, i + 1, i, i + 2, i + 3]))
def on_deck(g, x, n, h):
    """The deck height under a small building whose middle is on a road bridge and whose roof is above it, else None."""
    if not PROF or g.area > 250: return None
    zl = float(height(x, n)); pt = shapely.points(x, n)
    for j in rd_tree.query(pt, predicate='dwithin', distance=14.0):
        if ('r', int(j)) not in PROF: continue
        s, p, z = PROF[('r', int(j))]; r = ROADS[j]
        if shapely.distance(r[0], pt) > float(r[3]) / 2 + 1.0: continue
        zi = float(np.interp(shapely.line_locate_point(r[0], pt), s, z))
        if zl + 1.5 < zi < zl + h - 1.0: return False if shapely.distance(r[0], pt) < float(r[3]) / 2 - 0.5 else zi  # mapped in the roadway itself: it is left out
    return None
SVC = {}
def svc_ends(k):
    """For a service road: how far the street it leaves from stands above the drawn land at each of its two ends (0 where it meets none)."""
    if k not in SVC:
        g = ROADS[k][0]; c = shapely.get_coordinates(g)[:, :2]; out = []
        for e in (c[0], c[-1]):
            L = 0.0
            for j, _ in NODE.get(tuple(np.round(e, 2).tolist()), ()):
                sj = float(shapely.line_locate_point(ROADS[j][0], shapely.points(e))); q = shapely.get_coordinates(shapely.line_interpolate_point(ROADS[j][0], [max(0.0, sj - 1), min(ROADS[j][0].length, sj + 1)]))
                L = max(L, float(lift_at(e[0], e[1], q[1] - q[0])[0]))
            out.append(L)
        SVC[k] = (out[0], out[1], float(g.length))
    return SVC[k]
def raised(c, cl, k=None, s=None):
    """The lift of a road's points near a measured bridge, or None where it lies on the land as drawn. A service road is
    not lifted for its own sake (a car park on walls), but where it leaves a lifted street it starts at that street's
    height and runs down to the land, like a drive down a bank."""
    if APP['tree'] is None or cl > 6: return None
    if cl == 6:
        if k is None or s is None: return None
        L0, L1, ll = svc_ends(k)
        if max(L0, L1) < 0.3: return None
        s = np.asarray(s, float); lf = L0 * np.clip(1 - s / min(ll, max(25.0, L0 / 0.08)), 0, 1) + L1 * np.clip(1 - (ll - s) / min(ll, max(25.0, L1 / 0.08)), 0, 1)
        return lf if float(lf.max()) > 0.05 else None
    lf = lift_at(c[:, 0], c[:, 1], tangents(c)); return lf if float(lf.max()) > 0.05 else None
def level_of(c, w, lf):
    """The height of a raised road at each point, level across w: its lifted middle, or the highest land across it if that is higher."""
    w = np.broadcast_to(np.asarray(w, float), (len(c),)); t = tangents(c); t = t / (np.hypot(t[:, 0], t[:, 1])[:, None] + 1e-9); nrm = np.column_stack([-t[:, 1], t[:, 0]])
    hi = np.max([surface(c[:, 0] + nrm[:, 0] * w * f, c[:, 1] + nrm[:, 1] * w * f) for f in (-.5, -.25, .25, .5)], axis=0)
    return np.maximum(height(c[:, 0], c[:, 1]) + lf, hi) + LAY
def road_z(j, pt):
    """The height road j is drawn at, at a point on or beside it."""
    g = ROADS[j][0]; sj = float(shapely.line_locate_point(g, pt))
    if ('r', j) in PROF: s, p, z = PROF[('r', j)]; return float(np.interp(sj, s, z))
    q = shapely.get_coordinates(shapely.line_interpolate_point(g, [max(0.0, sj - 1), min(g.length, sj + 1)])); x, n = float(shapely.get_x(pt)), float(shapely.get_y(pt))
    return float(height(x, n)) + (float(lift_at(x, n, q[1] - q[0])[0]) if ROADS[j][1] <= 5 else 0.0)
def others(c, ws, zc, own=None, within=2.0):
    """The carriageways of the streets that lie level with a strip (points c, width ws, height zc) where they overlap it,
    as one shape, or None. Raised strips and decks hide one another by depth alone, not by the order they are painted in.
    So a pavement there is cut to this shape and never lies over a carriageway, its own or that of a street it meets,
    and no wall or parapet is built across it. A road passing under or over, more than `within` m apart, is left alone."""
    line = shapely.linestrings(c); band = line.buffer(float(np.max(ws)) / 2 + 0.5, cap_style='flat'); out = []
    cum = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(c, axis=0).T))])
    for j in rd_tree.query(band, predicate='intersects'):
        j = int(j); r = ROADS[j]
        if r[1] > 5 or j == own or r[0].geom_type != 'LineString': continue
        for g in shapely.get_parts(shapely.intersection(r[0], band.buffer(float(r[3]) + 2))):
            if g.geom_type != 'LineString' or g.length < 0.05: continue
            cw = g.buffer(float(r[3]) / 2, cap_style='flat'); x = shapely.intersection(cw, band)
            if x.is_empty or x.area < 0.05: continue
            pt = x.representative_point()
            if abs(road_z(j, pt) - float(np.interp(shapely.line_locate_point(line, pt), cum, zc))) < within: out.append(cw)
    return shapely.union_all(out) if out else None
def under(c, w, oth):
    """What is cut from a pavement strip: its own carriageway (points c, width w) and those of the streets level with it."""
    me = shapely.linestrings(c).buffer(float(np.min(w)) / 2 - 0.05, cap_style='flat')
    return me if oth is None else shapely.union(me, oth)
def clip_lines(g, bx):
    r = shapely.intersection(g, bx)
    for p in shapely.get_parts(r):
        if p.geom_type == 'LineString' and p.length > 0.1: yield p
        elif p.geom_type in ('MultiLineString', 'GeometryCollection'): yield from clip_lines(p, bx)
def land_water(bx, simp=0):
    oc = shapely.union_all([shapely.intersection(ocean_parts[k], bx) for k in oc_tree.query(bx, predicate='intersects')] or [Polygon()])
    wt, tid = [], []
    for k in wt_tree.query(bx, predicate='intersects'):
        q = shapely.intersection(wt_geo[k], bx)
        if q.is_empty: continue
        (tid if W_ITEMS[k][2] else wt).append((q, k))
    oc = shapely.union_all([oc] + [q for q, _ in tid]); inl = shapely.union_all([q for q, _ in wt] or [Polygon()])
    pr = shapely.union_all([shapely.intersection(piers[k], bx) for k in pier_tree.query(bx, predicate='intersects')] or [Polygon()])
    if simp: oc, inl = oc.simplify(simp), inl.simplify(simp); oc = oc if oc.is_valid else oc.buffer(0); inl = inl if inl.is_valid else inl.buffer(0)
    land = bx.difference(oc).difference(inl)
    return land, oc, inl, wt, pr
def skirt_edges(mesh, g, bx, hf, depth, mat):
    x0, n0, x1, n1 = bx.bounds
    for p in polys(g):
        for r in [p.exterior] + list(p.interiors):
            c = np.asarray(shapely.geometry.polygon.orient(Polygon(r)).exterior.coords)[:, :2]
            if r is not p.exterior: c = c[::-1]
            m = (c[1:] + c[:-1]) / 2; e = 0.02
            on = (abs(m[:, 0] - x0) < e) | (abs(m[:, 0] - x1) < e) | (abs(m[:, 1] - n0) < e) | (abs(m[:, 1] - n1) < e)
            k = np.where(~on)[0]
            if not len(k): continue
            a, b = c[k], c[k + 1]; za, zb = hf(a[:, 0], a[:, 1]), hf(b[:, 0], b[:, 1]); n = len(k); V = np.empty((4 * n, 4)); V[:, 3] = 0
            V[0::4] = np.column_stack([a, za, 0 * za]); V[1::4] = np.column_stack([b, zb, 0 * zb]); V[2::4] = np.column_stack([a, za - depth, 0 * za]); V[3::4] = np.column_stack([b, zb - depth, 0 * zb])
            o = np.arange(n) * 4; mesh.add(V, np.tile([mat, 128, 0, 0], (4 * n, 1)), np.column_stack([o, o + 2, o + 1, o + 1, o + 2, o + 3]))

def ground_tile(tx, ty):
    x0, n0 = tx * TILE, ty * TILE; bx = box(x0, n0, x0 + TILE, n0 + TILE)
    if not bx.intersects(LIMIT): return None
    land, oc, inl, wt, pr = land_water(bx)
    hasland = not land.is_empty and land.area > 1 or pr.area > 1
    if not hasland and inl.area < 1: return None
    cells = grid_cells(x0, n0, TILE, LAND_CELLS); ct = STRtree(cells)
    base, ov_, st, wa = Mesh(), Mesh(), Mesh(), Mesh()
    drape(base, land, cells, ct, MAT['land'], height)
    skirt_edges(base, land, bx, height, 7, MAT['seawall'])
    po = pr.difference(land).buffer(0)
    pz = lambda x, n: np.maximum(height(x, n), 2.5)
    if not po.is_empty: drape(base, po, cells, ct, MAT['pier'], pz); skirt_edges(base, po, bx, pz, 1.6, MAT['pier'])
    for q, k in wt:
        lvl = W_ITEMS[k][1]; hf = (lambda x, n, l=lvl: np.full(np.shape(x), l)) if lvl is not None else (lambda x, n: np.maximum(bil(LOWG, x, n) - 0.4, 0.75))
        drape(wa, q.buffer(0), cells, ct, MAT['water'], hf)
    seen_land = land if land.area < TILE * TILE - 1 else None
    byc = collections.defaultdict(list)
    for k in ar_tree.query(bx, predicate='intersects'): byc[AREAS[k][1]].append(k)
    for c in area_order:
        for k in sorted(byc.get(c, [])):
            q = shapely.intersection(AREAS[k][0], bx)
            if seen_land is not None and not q.is_empty: q = shapely.intersection(q, seen_land)
            drape(ov_, q, cells, ct, MAT[c], height, rnd=k % 256)
    rk = [k for k in rd_tree.query(bx.buffer(20), predicate='intersects')]
    # painted in this order, the last on top: paths, service roads, ramps, then streets up to motorways. A ramp ends on the
    # middle line of the road it joins, so it goes down first and that road, lines and all, is painted across its end.
    surf = sorted([k for k in rk if not ROADS[k][4]], key=lambda k: (-5.5 if ROADS[k][9] and ROADS[k][1] <= 5 else -ROADS[k][1], k))
    bxr = bx.buffer(16, join_style='mitre')
    def pieces(k):
        g = ROADS[k][0]
        # A strip ends square across its road, so one cut exactly at the tile's edge leaves a wedge of this tile uncovered
        # wherever the road crosses the edge at an angle; the neighbour's strip pokes into that wedge, but this tile's own
        # ground areas are painted over it. So each tile draws its roads a little past its edge and the two overlap.
        for p in clip_lines(g, bxr):
            c = densify(shapely.get_coordinates(p)[:, :2], STEP); s0 = float(shapely.line_locate_point(g, shapely.points(c[0]))); yield c, s0
    P = {k: [sec for c, s0 in pieces(k) for sec in sections(k, c, s0)] for k in surf}
    if REAL is not None:
        hit = REAL_T.query(bx.buffer(4), predicate='intersects')
        if len(hit):
            real = shapely.union_all(REAL[hit]); lim = bx if seen_land is None else shapely.intersection(bx, seen_land)
            near = lambda ks, pad: shapely.union_all([shapely.intersection(ROADS[k][0], bx.buffer(40)).buffer(ROADS[k][3] / 2 + pad) for k in ks] or [Polygon()])
            # a pavement along the real kerb of every fitted street that has one, then the road itself: plain asphalt in
            # the colour of a side street, and over that in the colour of the avenues and highways near them
            pv = [k for k in surf if k in FIT and ROADS[k][1] in (2, 3, 4, 5) and not ROADS[k][9]]
            if pv: drape(ov_, shapely.intersection(shapely.difference(shapely.intersection(real.buffer(1.8, quad_segs=2), near(pv, 6.0)), real), lim), cells, ct, MAT['sidewalk'], height)
            drape(ov_, shapely.intersection(real, lim), cells, ct, MAT['street'], height, rnd=192)  # 192: no lines, no traffic
            for name_, cls_ in (('avenue', (2, 3)), ('highway', (0, 1))):
                ks = [k for k in surf if ROADS[k][1] in cls_ and k in FIT]
                if ks: drape(ov_, shapely.intersection(shapely.intersection(real, near(ks, 9.0)), lim), cells, ct, MAT[name_], height, rnd=192)
    for k in surf:
        _, cl, mat, w, _, _, one, nl, _, link, _ = ROADS[k]
        if cl in (2, 3, 4, 5) and not link:
            for c, s, plain, cap in P[k]:
                lf = raised(c, cl); wr = width_along(k, s); ws = wr + (3.6 if cl < 5 else 2.6)
                if lf is None and k in FIT: continue  # its pavement runs along the real kerb, laid above
                if lf is None: ribbon(ov_, c, ws, MAT['sidewalk'], height(c[:, 0], c[:, 1]), cap=cap, lay=True); continue
                oth = others(c, ws, height(c[:, 0], c[:, 1]) + lf, own=k)
                ribbon(st, c, ws, MAT['sidewalk'], height(c[:, 0], c[:, 1]), cap=cap, lay=True, lift=lf, level=level_of(c, ws, lf) - 0.08, hole=under(c, wr, oth), gap=oth)  # a step under its road
    for k in surf:
        _, cl, mat, w, _, _, one, nl, _, link, _ = ROADS[k]; info = min(nl, 7) | (16 if one else 0) | (32 if link else 0)
        for c, s, plain, cap, xw in ((c, s, plain, (cap[0] and fi, cap[1] and la), xw) for c_, s_, plain, cap in P[k] for c, s, xw, fi, la in xsplit(k, c_, s_)):
            lf = raised(c, cl, k, s); wr = width_along(k, s); ws = wr + ((3.6 if cl < 5 else 2.6) if cl in (2, 3, 4, 5) and not link else 0.0)
            # 72 below: 8 paints a crossing's bars, 64 keeps the lane lines from running through them
            if xw and isinstance(wr, np.ndarray): wr = float(wr.mean())  # bars are ruled across the width: one width, or they wave
            tp = 128 if (isinstance(wr, np.ndarray) and float(np.ptp(wr)) > 0.3) or merging(k, s) else 0  # a funnel carries no drawn traffic: cars squeezed into narrowing lanes pile up; nor does a stretch that lies in a wider road
            ribbon(ov_ if lf is None else st, c, wr, mat, height(c[:, 0], c[:, 1]), info | (64 if plain else 0) | tp | (72 if xw else 0), cap=cap, along0=float(s[0]) + ALONG.get(k, 0.0), lay=True, lift=lf, level=None if lf is None else level_of(c, ws, lf), gap=None if lf is None or cl > 5 else others(c, wr, height(c[:, 0], c[:, 1]) + lf, own=k, within=0.6))
    for k in rn_tree.query(bx.buffer(40), predicate='intersects'):
        g, kd, w = RUN[k]
        if kd == 'taxiway':
            for p in clip_lines(g, bx.buffer(w / 2 + 4, join_style='mitre')): c = densify(shapely.get_coordinates(p)[:, :2], STEP); ribbon(ov_, c, w, MAT['taxiway'], height(c[:, 0], c[:, 1]), lay=True)
    for k in rn_tree.query(bx.buffer(40), predicate='intersects'):
        g, kd, w = RUN[k]
        if kd == 'runway':
            for p in clip_lines(g, bx.buffer(max(w, 30) / 2 + 4, join_style='mitre')): c = densify(shapely.get_coordinates(p)[:, :2], STEP); ribbon(ov_, c, max(w, 30), MAT['runway'], height(c[:, 0], c[:, 1]), 0, cap=False, along0=float(shapely.line_locate_point(g, shapely.points(c[0]))), lay=True)
    for k in rl_tree.query(bxr, predicate='intersects'):
        g, kd, br, tn, nm, sv = RAILS[k]
        if br: continue
        for p in clip_lines(g, bxr): c = densify(shapely.get_coordinates(p)[:, :2], STEP); lf = None if tn else raised(c, 2); ribbon(ov_ if lf is None else st, c, 3.0, MAT['rail'], height(c[:, 0], c[:, 1]), 1 if kd in ('light_rail', 'tram') else 0, cap=False, along0=float(shapely.line_locate_point(g, shapely.points(c[0]))), lay=True, lift=lf)
    for tag, arr, tree in (('r', ROADS, rd_tree), ('t', RAILS, rl_tree)):
        for k in tree.query(bx, predicate='intersects'):
            if (tag, k) not in PROF or (tag == 'r' and k in BESIDE): continue
            s, p, z = PROF[(tag, k)]; m = p[len(p) // 2]
            if not (x0 <= m[0] < x0 + TILE and n0 <= m[1] < n0 + TILE): continue
            if tag == 'r': w, mat, info = width_along(k, s), ROADS[k][2], min(ROADS[k][7], 7) | (16 if ROADS[k][6] else 0) | (32 if ROADS[k][9] else 0); cl = ROADS[k][1]
            else: w, mat, info, cl = 3.6, MAT['rail'], 0, 2
            sw_ = cl in (2, 3, 4, 5) and tag == 'r' and not ROADS[k][9]; a0 = ALONG.get(k, 0.0) if tag == 'r' else 0.0
            hug = np.clip(1.5 - (z - surface(p[:, 0], p[:, 1]) - lift_at(p[:, 0], p[:, 1], tangents(p)) * (cl <= 5)) / 0.8, 0, 1) if HAG is not None else None  # low over the land or the road it meets
            wu = w + ((3.6 if cl < 5 else 2.6) if sw_ else 0.8); oth = others(p, wu, z, own=k) if tag == 'r' and cl <= 5 else None
            ribbon(st, p, wu, MAT['sidewalk'] if sw_ else MAT['deckside'], z - 0.06, cap=False, skirt=1.2 if cl < 6 else 0.5, skmat=MAT['deckside'] if cl < 6 else None, hug=hug, hole=under(p, w, oth) if oth is not None else None, gap=oth)
            if tag != 'r' or k not in RS: ribbon(st, p, w, mat, z + 0.05, info, cap=False, along0=a0, hug=hug); continue
            for c_, s_, plain, _ in sections(k, p, 0.0):  # as on the land: bare asphalt under a junction, no lines in a funnel
                w_ = width_along(k, s_); tp = 128 if (isinstance(w_, np.ndarray) and float(np.ptp(w_)) > 0.3) or merging(k, s_) else 0
                ribbon(st, c_, w_, mat, np.interp(s_, s, z) + 0.05, info | (64 if plain else 0) | tp, cap=False, along0=a0 + float(s_[0]), hug=None if hug is None else np.interp(s_, s, hug))
    S_ = {**secs('b', base, x0 + 500, n0 + 500), **secs('o', ov_, x0 + 500, n0 + 500), **secs('s', st, x0 + 500, n0 + 500), **secs('w', wa, x0 + 500, n0 + 500)}
    if not S_: return None
    write(f'{OUT}/g/{tx}_{ty}.bin', {}, S_)
    return (tx, ty, base.n, ov_.n, st.n)

def far_tile(tx, ty):
    SZ = 4000; x0, n0 = tx * SZ, ty * SZ; bx = box(x0, n0, x0 + SZ, n0 + SZ)
    if not bx.intersects(LIMIT): return None
    bx = bx.intersection(LIMIT)
    land, oc, inl, wt, pr = land_water(bx, 6)
    if land.is_empty and inl.is_empty: return None
    cells = grid_cells(x0, n0, SZ, 32); ct = STRtree(cells); base, ov_, wa = Mesh(), Mesh(), Mesh()
    drape(base, land, cells, ct, MAT['land'], height); skirt_edges(base, land, bx, height, 7, MAT['seawall'])
    for q, k in wt:
        if q.area < 3000: continue
        lvl = W_ITEMS[k][1]; hf = (lambda x, n, l=lvl: np.full(np.shape(x), l)) if lvl is not None else (lambda x, n: np.maximum(bil(LOWG, x, n) - 0.4, 0.75))
        drape(wa, q.simplify(5).buffer(0), cells, ct, MAT['water'], hf)
    byc = collections.defaultdict(list)
    for k in ar_tree.query(bx, predicate='intersects'):
        if AREAS[k][0].area > 4000 and AREAS[k][1] not in ('parking', 'pitch', 'track', 'playground', 'pool') or AREAS[k][0].area > 15000: byc[AREAS[k][1]].append(k)
    for c in area_order:
        for k in byc.get(c, []):
            g = AREAS[k][0].simplify(8); q = shapely.intersection(g if g.is_valid else g.buffer(0), bx); q = shapely.intersection(q, land); drape(ov_, q, cells, ct, MAT[c], height, rnd=k % 256)
    for k in sorted(rd_tree.query(bx, predicate='intersects'), key=lambda k: -ROADS[k][1]):
        g, cl, mat, w, br, ly, one, nl, _, link, _ = ROADS[k]
        if cl > 4: continue
        for p in clip_lines(g.simplify(4), bx):
            c = densify(shapely.get_coordinates(p)[:, :2], 125); z = height(c[:, 0], c[:, 1])
            if ('r', k) in PROF: s, pp, zz = PROF[('r', k)]; z = np.maximum(z, np.interp([shapely.line_locate_point(g, shapely.points(q)) for q in c], s, zz))
            ribbon(ov_, c, w + (2.5 if cl < 4 else 1.0), mat, z, min(nl, 7) | (16 if one else 0), cap=False)
    for k in rl_tree.query(bx, predicate='intersects'):
        if RAILS[k][0].length < 40 or RAILS[k][5]: continue
        for p in clip_lines(RAILS[k][0].simplify(4), bx): c = densify(shapely.get_coordinates(p)[:, :2], 125); ribbon(ov_, c, 4, MAT['rail'], height(c[:, 0], c[:, 1]), 0, cap=False)
    for k in rn_tree.query(bx, predicate='intersects'):
        g, kd, w = RUN[k]
        for p in clip_lines(g, bx): c = densify(shapely.get_coordinates(p)[:, :2], 125); ribbon(ov_, c, w, MAT[kd], height(c[:, 0], c[:, 1]), 0, cap=False)
    S_ = {**secs('b', base, x0 + 2000, n0 + 2000), **secs('o', ov_, x0 + 2000, n0 + 2000), **secs('w', wa, x0 + 2000, n0 + 2000)}
    if not S_: return None
    write(f'{OUT}/f/{tx}_{ty}.bin', {}, S_)
    return (tx, ty, base.n, ov_.n)

# ------------------------------------------------------------------ buildings, areas, trees & lights
LIMIT = box(X0, N0, X1, N1)
STY = {k: i for i, k in enumerate(['wood', 'brick', 'brownstone', 'stone', 'concrete', 'glass', 'industrial', 'civic', 'structure', 'modern'])}
# named areas, drawn by someone local in cities/<id>/areas.geojson (polygons with a "name"). Without the file the
# 2.5 km about the centre is one area named after the city, so a first bake still has a lit, built-up middle.
areas_path = os.path.join(CITY_DIR, 'areas.geojson')
HOODS = []
if os.path.exists(areas_path):
  for f in json.load(open(areas_path, encoding='utf8'))['features']:
      g = to_local(shapely.geometry.shape(f['geometry'])); g = g if g.is_valid else g.buffer(0)
      HOODS.append((f['properties'].get('name') or '?', g))
else:
    HOODS.append((CITY['name'], shapely.Point(0, 0).buffer(2500)))
HTREE = STRtree([g for _, g in HOODS])
# areas built up enough for town streets and lamps: the city's list, or every named area
TOWNS = set(BAKE.get('dense') or [n for n, _ in HOODS])

def parse_num(s):
    m = re.search(r'[\d.]+', str(s or ''))
    return float(m.group(0)) if m else None

# OSM buildings lookup for heights, levels, names, and building type
OB, OBT = [], []  # OBT: the height is a surveyed tag, not a count of floors
for g, btype, nm, ht, lv, rs in L.get('osm_building', []):
    h = parse_num(ht)
    fl = parse_num(lv)
    if h is None and fl: h = fl * 3.2 + 1.2
    OB.append((g, g.representative_point(), btype or '', nm or '', h, fl, rs or '')); OBT.append(parse_num(ht) is not None)
OTREE = STRtree([x[1] for x in OB]) if OB else None

rows = con.execute(f"select height, num_floors, min_height, roof_shape, subtype, class, has_parts, name, wkb from '{GEO}/overture/building.parquet'").fetchall()
bg = shapely.from_wkb([bytes(r[8]) for r in rows]) if rows else np.array([], dtype=object)
if len(bg):
    bg = shapely.transform(bg, lambda c: np.column_stack(fwd(c[:, 0], c[:, 1])))
cent = shapely.get_coordinates(shapely.centroid(bg)) if len(bg) else np.zeros((0, 2))
bt = np.floor(cent / TILE).astype(int) if len(bg) else np.zeros((0, 2), int)
BYT = collections.defaultdict(list)
for k, (a, b) in enumerate(bt): BYT[(int(a), int(b))].append(k)
BAREA = shapely.area(bg) if len(bg) else np.zeros(0)
log('overture buildings', len(rows), 'osm buildings', len(OB), 'areas', len(HOODS))

def hood_at(x, n):
    r = HTREE.query(shapely.points(x, n), predicate='within'); return HOODS[r[0]][0] if len(r) else ''

# What the assessors record for the lot a building stands on, if the city's recipe left it in <geo>/misc/parcels.pkl:
# the year built and a use class (1 house, 2 flats, 3 shops and offices, 4 industry, 5 public). It steers the choice of
# wall material below. It is an inference from age and use, not a record of what the walls are made of.
PARCELS = None
if os.path.exists(f'{GEO}/misc/parcels.pkl'):
    _pp = pickle.load(open(f'{GEO}/misc/parcels.pkl', 'rb')); _pg = shapely.from_wkb(_pp['wkb'])
    PARCELS = (shapely.STRtree(_pg), _pp['year'], _pp['use']); log('parcels', len(_pg), 'with a year built', int((_pp['year'] > 0).sum()))
def parcel(x, n):
    """(year built or 0, use class or 0) of the lot at a point."""
    if PARCELS is None: return 0, 0
    r = PARCELS[0].query(shapely.points(x, n), predicate='within')
    if not len(r): return 0, 0
    yr = PARCELS[1][r]; us = PARCELS[2][r]
    return int(yr[yr > 0].min()) if (yr > 0).any() else 0, int(us[us > 0][0]) if (us > 0).any() else 0

def style(hood, h, area, cls, sub, rnd, yr=0, use=0):
    if yr or use:
        s_ = style_by_age(h, area, cls, sub, rnd, yr, use)
        if s_: return s_
    return style_plain(hood, h, area, cls, sub, rnd)

def style_by_age(h, area, cls, sub, rnd, yr, use):
    old, mid = 0 < yr < 1940, 1940 <= yr < 1978
    if cls in ('church', 'cathedral', 'chapel', 'abbey', 'castle', 'courthouse', 'museum'): return None
    if cls in ('university', 'college', 'school', 'library', 'hospital', 'civic', 'government', 'public', 'train_station') or sub in ('civic', 'religious', 'education', 'medical') or use == 5:
        if old: return 'stone' if rnd < .55 else ('brick' if rnd < .9 else 'brownstone')
        if mid: return 'concrete' if rnd < .4 else ('brick' if rnd < .75 else 'civic')
        if yr: return 'modern' if rnd < .5 else ('glass' if rnd < .75 and h > 12 else 'brick')
        return None
    if use == 4 or cls in ('industrial', 'warehouse', 'factory') or sub == 'industrial': return 'brick' if old and h > 7 else 'industrial'
    if h > 22:
        if old: return 'stone' if rnd < .5 else 'brick'
        if mid: return 'concrete' if rnd < .5 else ('modern' if rnd < .8 else 'brick')
        return ('glass' if rnd < .5 else 'modern') if yr else None
    if use == 1 and h < 15: return 'wood' if rnd < (.84 if old else .93) else 'brick'  # New England houses are timber, a few brick
    if use in (2, 3):
        if area < 260 and h < 12 and use == 2: return 'wood' if rnd < .7 else 'brick'  # flats in a converted house
        if old: return 'brick' if rnd < .62 else ('brownstone' if rnd < .74 else 'stone')
        if mid: return 'brick' if rnd < .45 else ('concrete' if rnd < .8 else 'modern')
        if yr: return ('modern' if rnd < .5 else ('glass' if rnd < .7 and h > 12 else 'brick')) if area > 400 else ('wood' if rnd < .6 else 'modern')
        if use == 3 and area > 900 and h < 11: return 'industrial' if rnd < .5 else 'concrete'  # a big low shed of a shop
    return None

def style_plain(hood, h, area, cls, sub, rnd):
    if cls in ('industrial', 'warehouse', 'factory', 'hangar', 'farm_auxiliary', 'barn', 'cowshed', 'shed') or sub == 'industrial' or sub == 'agricultural': return 'industrial'
    if cls in ('church', 'cathedral', 'chapel', 'abbey', 'castle', 'civic', 'government', 'library', 'museum', 'courthouse', 'university', 'college', 'school', 'hospital', 'public', 'train_station') or sub in ('civic', 'religious', 'education', 'medical'):
        return 'stone' if cls in ('church', 'cathedral', 'chapel', 'abbey', 'castle', 'courthouse', 'museum') else ('modern' if h > 16 and rnd < .4 else 'civic')
    if h > 22: return 'modern' if rnd < .5 else ('glass' if rnd < .8 else 'stone')
    if hood in TOWNS:
        if area > 1200 and h < 13: return 'industrial' if rnd < .4 else 'modern'
        if h > 11: return 'stone' if rnd < .45 else ('brick' if rnd < .75 else 'modern')
        return 'wood' if rnd < .55 else ('stone' if rnd < .82 else 'brick')
    if area > 900 and h < 11: return 'industrial' if rnd < .7 else 'concrete'
    if h < 12 and area < 450: return 'wood' if rnd < .88 else 'stone'
    return 'stone' if rnd < .5 else ('modern' if rnd < .8 else 'brick')

# Named landmarks get their own materials (tints: 3 white steeple or tower, 9 white structure): bake.json "landmarks"
LANDMARKS = [(re.compile(p, re.I), sty, tint) for p, sty, tint in BAKE.get('landmarks', [])]
def landmark(nm):
    for rx, sty, tint in LANDMARKS:
        if rx.search(nm or ''): return sty, tint
    return None

def rnd01(x, n): return (math.sin(x * 12.9898 + n * 78.233) * 43758.5453) % 1.0
class BMesh:
    def __init__(s): s.p = []; s.a = []; s.i = []; s.n = 0
    def add(s, v, base, sty, rnd, idx, top, ox, on, tint=0):
        q = np.empty((len(v), 4), 'i2'); q[:, 0] = np.clip(np.round((v[:, 0] - ox) * Q), -32767, 32767); q[:, 1] = np.clip(np.round(v[:, 2] * Q), -32767, 32767)
        q[:, 2] = np.clip(np.round(-(v[:, 1] - on) * Q), -32767, 32767); q[:, 3] = np.clip(np.round((v[:, 2] - base) * 8), -32767, 32767)
        a = np.tile(np.array([sty, int(rnd * 255), min(255, int(round(top - base))), tint], 'u1'), (len(v), 1))
        s.p.append(q); s.a.append(a); s.i.append(np.asarray(idx, 'i8').reshape(-1) + s.n); s.n += len(v)
    def secs(s, pre=''):
        if not s.n: return {}
        i = np.concatenate(s.i).astype('u4'); i = i.astype('u2') if s.n < 65536 else i
        return {pre + 'p': np.concatenate(s.p), pre + 'a': np.concatenate(s.a), pre + 'i': i}
def extrude(p, z0, z1, below=4.0):
    ext = [np.asarray(shapely.geometry.polygon.orient(p).exterior.coords)[:-1, :2]] + [np.asarray(r.coords)[:-1, :2] for r in shapely.geometry.polygon.orient(p).interiors]
    V, I, n = [], [], 0
    for r in ext:
        k = len(r); V.append(np.column_stack([r, np.full(k, z0 - below)])); V.append(np.column_stack([r, np.full(k, z1)])); j = (np.arange(k) + 1) % k; a = np.arange(k)
        I.append(np.column_stack([n + a, n + j, n + k + a, n + j, n + k + j, n + k + a])); n += 2 * k
    v = np.concatenate(ext); t = earcut.triangulate_float64(v, np.cumsum([len(r) for r in ext]).astype('u4')).reshape(-1, 3)
    if len(t):
        A = v[t]; cr = (A[:, 1, 0] - A[:, 0, 0]) * (A[:, 2, 1] - A[:, 0, 1]) - (A[:, 1, 1] - A[:, 0, 1]) * (A[:, 2, 0] - A[:, 0, 0]); t = np.where((cr < 0)[:, None], t[:, ::-1], t)
        V.append(np.column_stack([v, np.full(len(v), z1)])); I.append(t + n)
    return np.concatenate(V), np.concatenate([x.reshape(-1) for x in I])
def obb(p):
    r = shapely.minimum_rotated_rectangle(p)
    if r.geom_type != 'Polygon': return None
    c = np.asarray(shapely.geometry.polygon.orient(r).exterior.coords)[:4, :2]; a, b = np.hypot(*(c[1] - c[0])), np.hypot(*(c[2] - c[1]))
    if a < b: c = np.roll(c, -1, axis=0); a, b = b, a
    return c, a, b, r.area
def gable(c, z0, eave, ridge, hip, below=4.0):
    m1, m2 = (c[1] + c[2]) / 2, (c[3] + c[0]) / 2; d = m2 - m1; m1, m2 = m1 + d * hip, m2 - d * hip
    V = np.array([[*q, z0 - below] for q in c] + [[*q, eave] for q in c] + [[*m1, ridge], [*m2, ridge]])
    I = []
    for k in range(4): j = (k + 1) % 4; I += [k, j, 4 + k, j, 4 + j, 4 + k]
    I += [4, 5, 8, 4, 8, 9, 6, 7, 9, 6, 9, 8, 5, 6, 8, 7, 4, 9]
    return V, np.array(I)

# Index OSM tree nodes & lamps by tile
OSM_TREES = collections.defaultdict(list)
for x, y, lt, ht in L.get('tree', []):
    h = parse_num(ht) or (7.5 + rnd01(x, y) * 6.5)
    OSM_TREES[(int(x // TILE), int(y // TILE))].append((x, y, float(np.clip(h, 3.0, 26.0))))

LIGHTS = collections.defaultdict(list)
# the third number is the way a lamp's arm points, towards its road: degrees anticlockwise from east plus one, or 0 where no road is near
_lp = np.array([(x, y) for x, y in L.get('lamp', [])], 'f8').reshape(-1, 2)
if len(_lp) and len(ROADS):
    _rg = np.array([r[0] for r in ROADS], dtype=object); _pt = shapely.points(_lp[:, 0], _lp[:, 1])
    _ia, _ib = shapely.STRtree(_rg).query_nearest(_pt, max_distance=18.0, all_matches=False); _hd = np.zeros(len(_lp))
    for a_, b_ in zip(_ia, _ib):
        q_ = _rg[b_].interpolate(_rg[b_].project(_pt[a_])); dx_, dy_ = q_.x - _lp[a_, 0], q_.y - _lp[a_, 1]
        if math.hypot(dx_, dy_) > 0.3: _hd[a_] = 1 + round(math.degrees(math.atan2(dy_, dx_))) % 360
    # A mapped lamp stands where it really is, but the streets here are drawn to rule and may be wider than the real ones.
    # One that falls inside a drawn carriageway is moved straight out to that street's kerb.
    _st = [k for k, r in enumerate(ROADS) if r[1] <= 5]; _sg = np.array([ROADS[k][0] for k in _st], dtype=object); _hw = np.array([ROADS[k][3] / 2 for k in _st]); _mv = 0
    for a_, b_ in zip(*shapely.STRtree(_sg).query(_pt, predicate='dwithin', distance=float(_hw.max()) + 0.3)):
        pt_ = shapely.points(_lp[a_]); d_ = float(shapely.distance(_sg[b_], pt_))
        if d_ >= _hw[b_] + 0.3: continue
        q_ = _sg[b_].interpolate(_sg[b_].project(pt_)); v_ = np.array([_lp[a_, 0] - q_.x, _lp[a_, 1] - q_.y])
        if d_ < 0.05: e_ = _sg[b_].interpolate(min(_sg[b_].project(pt_) + 1.0, _sg[b_].length)); v_ = np.array([-(e_.y - q_.y), e_.x - q_.x])
        v_ = v_ / max(float(np.hypot(*v_)), 1e-6); _lp[a_] = (q_.x + v_[0] * (_hw[b_] + 0.7), q_.y + v_[1] * (_hw[b_] + 0.7)); _hd[a_] = 1 + round(math.degrees(math.atan2(-v_[1], -v_[0]))) % 360; _mv += 1
    log('mapped lamps moved from a carriageway to its kerb:', _mv)
    for (x, y), h_ in zip(_lp, _hd): LIGHTS[(int(x // TILE), int(y // TILE))].append((float(x), float(y), float(h_)))
# More lamps by rule, so built-up areas glow at night. Where the city gives a night-time brightness grid (ras/ntl.npy,
# with ras/ntl.json for its corners) a street gets lamps where the satellite record shows light, closer together the
# brighter it is, and none where a mapped lamp already stands. Without the grid, lit and town-centre streets get them.
NTL = None
if os.path.exists(f'{GEO}/ras/ntl.npy') and os.path.exists(f'{GEO}/ras/ntl.json'):
    NTL = np.load(f'{GEO}/ras/ntl.npy'); _nj = json.load(open(f'{GEO}/ras/ntl.json'))
def night(x, n):
    lon, lat = inv(x, n); (a0, a1), (b0, b1) = _nj['lon'], _nj['lat']; hh, ww = NTL.shape
    j_ = min(max(int(round((float(lon) - a0) / (a1 - a0) * (ww - 1))), 0), ww - 1); i_ = min(max(int(round((float(lat) - b0) / (b1 - b0) * (hh - 1))), 0), hh - 1)
    return float(NTL[i_, j_])
_cand = []
for g, cl, mat, w, br, lyr, one, nl, name, link, lit in ROADS:
    if cl > 5 or link or g.length < 15: continue
    mp = g.interpolate(0.5, normalized=True)
    if NTL is not None:
        glow = night(mp.x, mp.y)
        if lit != 'yes' and glow < 8.0: continue
        step = (40.0 if glow >= 45 else 52.0 if glow >= 20 else 66.0) - (6.0 if cl <= 3 else 0.0)
    else:
        if lit != 'yes' and hood_at(mp.x, mp.y) not in TOWNS: continue
        step = 44.0 if cl <= 3 else 56.0
    # a lamp stands at the kerb, on alternate sides of the street, not over the centre line
    for i, s in enumerate(np.arange(step * 0.5, g.length, step)):
        pt = g.interpolate(float(s)); p2 = g.interpolate(float(min(s + 2.0, g.length))); p1 = g.interpolate(float(max(s - 2.0, 0.0)))
        dx, dy = p2.x - p1.x, p2.y - p1.y; d = math.hypot(dx, dy) or 1.0; off = (w / 2 + 0.7) * (1 if i % 2 == 0 else -1)
        lx, ly = pt.x - dy / d * off, pt.y + dx / d * off
        _cand.append((float(lx), float(ly), float(1 + round(math.degrees(math.atan2(pt.y - ly, pt.x - lx))) % 360)))
if _cand:
    _ca = np.array(_cand); _keep = np.ones(len(_ca), bool)
    if NTL is not None and len(_lp):
        _near = shapely.STRtree(shapely.points(_lp[:, 0], _lp[:, 1])).query(shapely.points(_ca[:, 0], _ca[:, 1]), predicate='dwithin', distance=28.0)[0]; _keep[_near] = False
    # a lamp at one street's kerb may stand in the roadway of the street beside or across it (a junction, the other
    # carriageway of a divided road, a ramp): those are left out
    _st = [k for k, r in enumerate(ROADS) if r[1] <= 5]; _sg = np.array([ROADS[k][0] for k in _st], dtype=object); _hw = np.array([ROADS[k][3] / 2 for k in _st]); _cp = shapely.points(_ca[:, 0], _ca[:, 1])
    _a, _b = shapely.STRtree(_sg).query(_cp, predicate='dwithin', distance=float(_hw.max()) + 0.3); _in = shapely.distance(_sg[_b], _cp[_a]) < _hw[_b] + 0.3; _keep[_a[_in]] = False
    for lx, ly, h_ in _ca[_keep]: LIGHTS[(int(lx // TILE), int(ly // TILE))].append((float(lx), float(ly), float(h_)))
    log('lamps', 'mapped', len(_lp), 'added by rule', int(_keep.sum()), 'from night lights' if NTL is not None else 'by town rule')
# Lanterns: a lamp on a campus, in a park or on a square is a short post with a lantern on top, not a roadway lamp with an
# arm, and is marked by having no heading. That covers mapped lamps and lamps by rule on small streets there, and it adds
# lanterns along the lit footpaths of those places (with the brightness grid: only where the satellite record shows light).
_soft = [p for p, c in AREAS if c in ('campus', 'park', 'plaza') and p.area > 400]
if _soft:
    _st = shapely.STRtree(_soft); _nl = 0
    _big = shapely.STRtree([r[0] for r in ROADS if r[1] <= 3]) if any(r[1] <= 3 for r in ROADS) else None
    for k_, v_ in LIGHTS.items():
        if not v_: continue
        a_ = np.array(v_); pt_ = shapely.points(a_[:, 0], a_[:, 1]); hit = np.zeros(len(a_), bool); hit[_st.query(pt_, predicate='dwithin', distance=10.0)[0]] = True
        if _big is not None: hit[_big.query(pt_, predicate='dwithin', distance=14.0)[0]] = False  # a main road keeps its roadway lamps
        a_[hit, 2] = 0.0; _nl += int(hit.sum()); LIGHTS[k_] = [tuple(r_) for r_ in a_]
    _pc = []
    for g, cl, mat, w, br, lyr, one, nl, name, link, lit in ROADS:
        if cl not in (7, 8) or br or g.length < 25: continue
        mp = g.interpolate(0.5, normalized=True)
        if not len(_st.query(mp, predicate='within')): continue
        if lit != 'yes' and (NTL is None or night(mp.x, mp.y) < 15.0): continue
        for i, s_ in enumerate(np.arange(16.0, g.length, 32.0)):
            pt = g.interpolate(float(s_)); p2 = g.interpolate(float(min(s_ + 2.0, g.length))); p1 = g.interpolate(float(max(s_ - 2.0, 0.0)))
            dx, dy = p2.x - p1.x, p2.y - p1.y; d = math.hypot(dx, dy) or 1.0; off = (w / 2 + 0.5) * (1 if i % 2 == 0 else -1)
            _pc.append((float(pt.x - dy / d * off), float(pt.y + dx / d * off)))
    if _pc:
        # none within 16 m of a lamp that is already there, nor of a lantern already placed on a neighbouring path
        _pa = np.array(_pc); _all = np.array([(r_[0], r_[1]) for v_ in LIGHTS.values() for r_ in v_]).reshape(-1, 2); _ok = np.ones(len(_pa), bool)
        if len(_all): _ok[shapely.STRtree(shapely.points(_all[:, 0], _all[:, 1])).query(shapely.points(_pa[:, 0], _pa[:, 1]), predicate='dwithin', distance=16.0)[0]] = False
        _cell = set()
        for j_ in np.nonzero(_ok)[0]:
            c_ = (int(_pa[j_, 0] // 16), int(_pa[j_, 1] // 16))
            if c_ in _cell: _ok[j_] = False; continue
            _cell.add(c_); LIGHTS[(int(_pa[j_, 0] // TILE), int(_pa[j_, 1] // TILE))].append((float(_pa[j_, 0]), float(_pa[j_, 1]), 0.0))
        log('lanterns', _nl, 'lamps on campuses, parks and squares,', int(_ok.sum()), 'added along their paths')
    else: log('lanterns', _nl, 'lamps on campuses, parks and squares')
LIGHTS = {k: np.array(v[:1200]) for k, v in LIGHTS.items()}

# Canopy areas for organic tree synthesis in woods, parks & nature reserves 
CANOPY_DENSITY = {'wood': 18.0, 'park': 28.0, 'reserve': 34.0, 'golf': 48.0, 'scrub': 42.0, 'cemetery': 38.0}

def measured_roofs(tx, ty):
    """Measured roof models for the buildings of one tile, if the city's recipe left any in <geo>/roofs/<tx>_<ty>.pkl
    (see cities/new-haven/bake/fetch_roofs.py): each is (footprint as WKB, roof points, roof triangles, roof edges that need a
    wall under them, roof top), in metres above the building's own ground. A model belongs to the footprint it overlaps most.
    Returns ({footprint: its models}, the footprints to leave out because a neighbour's model already covers them,
    models that no footprint claims and whose middle is in this tile, {footprint: the tallest model on a footprint the
    models cover only in part}, whether the survey has models for this tile at all)."""
    f = f'{GEO}/roofs/{tx}_{ty}.pkl'
    if not os.path.exists(f): return {}, set(), [], {}, False
    recs = pickle.load(open(f, 'rb'))
    if not recs: return {}, set(), [], {}, False
    fps = shapely.from_wkb([r[0] for r in recs]); fa = shapely.area(fps)
    cand = np.array([j for dx in (-1, 0, 1) for dy in (-1, 0, 1) for j in BYT.get((tx + dx, ty + dy), []) if BAREA[j] >= 12], dtype=int)
    best, pairs = {}, []
    if len(cand):
        cg = bg[cand]; si, ci = STRtree(cg).query(fps, predicate='intersects')
        with np.errstate(all='ignore'):
            try: ov = shapely.area(shapely.intersection(fps[si], cg[ci]))
            except Exception: ov = shapely.area(shapely.intersection(shapely.make_valid(fps[si]), shapely.make_valid(cg[ci])))
        for m, c, o in zip(si.tolist(), ci.tolist(), ov.tolist()):
            if o <= 0.5: continue
            j = int(cand[c]); pairs.append((m, j, o))
            if o > best.get(m, (0.0, -1))[0]: best[m] = (o, j)
    by = collections.defaultdict(list)
    for m, (o, j) in best.items():
        if o > 0.3 * fa[m] or o > 0.5 * BAREA[j]: by[j].append(m)
    cov = collections.Counter()
    for m, j, o in pairs: cov[j] += o
    use = {j: [recs[m] for m in ms] for j, ms in by.items() if cov[j] >= 0.5 * BAREA[j]}
    drawn = {m for j, ms in by.items() if j in use for m in ms}; covd = collections.Counter()
    for m, j, o in pairs:
        if m in drawn: covd[j] += o
    skip = {j for j, o in covd.items() if j not in use and o >= 0.6 * BAREA[j]}
    x0, n0 = tx * TILE, ty * TILE; cen = shapely.get_coordinates(shapely.centroid(fps))
    extra = [recs[m] for m in range(len(recs)) if best.get(m, (0.0, -1))[0] < 0.1 * fa[m] and fa[m] >= 20 and x0 <= cen[m, 0] < x0 + TILE and n0 <= cen[m, 1] < n0 + TILE]
    # A footprint the survey's models cover only in part keeps its one-height shape, but is not taller than they are: a
    # garage under a tree is then not pushed up to the height of the tree's crown.
    top = {}
    for m, j, o in pairs:
        if j not in use and cov[j] >= 0.25 * BAREA[j]: top[j] = max(top.get(j, 0.0), float(recs[m][4]))
    return use, skip, extra, top, True
def roof_mesh(V, T, Wl, z0, below=4.0):
    """Triangles for one measured roof standing on ground z0: the roof itself, and a wall under each of its open edges
    (Wl: pairs of roof points). A wall shares its top points with the roof and has one point at its foot under each."""
    v = V.astype('f8'); v[:, 2] += z0; Wl = Wl.astype('i8'); u, inv = np.unique(Wl.reshape(-1), return_inverse=True); foot = v[u].copy(); foot[:, 2] = z0 - below
    fa, fb = len(v) + inv.reshape(-1, 2)[:, 0], len(v) + inv.reshape(-1, 2)[:, 1]; a, b = Wl[:, 0], Wl[:, 1]
    return np.vstack([v, foot]), np.concatenate([T.astype('i8').reshape(-1), np.column_stack([fa, fb, a, fb, b, a]).reshape(-1)])
def building_tile(tx, ty):
    x0, n0 = tx * TILE, ty * TILE; ox, on = x0 + 500, n0 + 500; bx = box(x0, n0, x0 + TILE, n0 + TILE)
    B, M = BMesh(), BMesh(); names = {}; info = []; tall = []
    bld_geoms = []
    def emit_mid(foot, z0, top, sty, r, tint=0):
        o = obb(foot)
        if o is None: return
        c, a, b, ar = o
        if foot.area / max(ar, 1) > 0.72 or foot.area < 350: v, i = extrude(Polygon(c), z0, top, 3)
        else:
            s = foot.simplify(2.5)
            if not s.is_valid or s.geom_type != 'Polygon': s = Polygon(c)
            v, i = extrude(Polygon(s.exterior), z0, top, 3)
        M.add(v, z0, sty, r, i, top, ox, on, tint); tall.append((v, z0, sty, r, i, top, foot.area, tint))
    def rec(x_0, n_0, x_1, n_1, z0, top, name):
        k = 0
        if name: k = names.setdefault(name, len(names) + 1)
        info.append([round((x_0 - ox) * 4), round((n_0 - on) * 4), round((x_1 - ox) * 4), round((n_1 - on) * 4), round(z0 * 4), round(top * 4), k])

    ks = BYT.get((tx, ty), [])
    RUSE, RSKIP, REXTRA, RTOP, RHAS = measured_roofs(tx, ty)
    for _, V_, T_, W_, top_ in REXTRA:  # a building the survey has and the footprints do not
        x, n = float(V_[:, 0].mean()), float(V_[:, 1].mean()); z0 = float(height(V_[:, 0], V_[:, 1]).min()); r = rnd01(x, n); A_ = V_[T_.astype('i8')]
        sty = STY[style(hood_at(x, n), top_, 0.5 * float(np.abs((A_[:, 1, 0] - A_[:, 0, 0]) * (A_[:, 2, 1] - A_[:, 0, 1]) - (A_[:, 1, 1] - A_[:, 0, 1]) * (A_[:, 2, 0] - A_[:, 0, 0])).sum()), '', '', r)]
        v, t = roof_mesh(V_, T_, W_, z0); B.add(v, z0, sty, r, t, z0 + top_, ox, on); rec(float(V_[:, 0].min()), float(V_[:, 1].min()), float(V_[:, 0].max()), float(V_[:, 1].max()), z0, z0 + top_, '')
    for k in ks:
        hgt, fl, minh, rs, sub, cls, parts, name, _ = rows[k]; g = bg[k]; x, n = cent[k]
        if BAREA[k] < 12: continue
        bld_geoms.append(g)
        osm_h, osm_fl, osm_nm, osm_ty, tagged = None, None, '', '', False
        if OTREE is not None:
            hits = OTREE.query(g, predicate='intersects')
            for j in hits:
                _, _, bt_, nm_, h_, fl_, _ = OB[j]
                if nm_ and not osm_nm: osm_nm = nm_
                if bt_ and bt_ != 'yes' and not osm_ty: osm_ty = bt_
                if h_ and (osm_h is None or h_ > osm_h): osm_h = h_; tagged = OBT[j]
                if fl_ and (osm_fl is None or fl_ > osm_fl): osm_fl = fl_
        nm = name or osm_nm or ''
        bcls = cls or osm_ty or ''
        h = float(hgt) if (hgt and hgt > 2) else osm_h
        floors = fl or osm_fl
        if h is None and floors: h = float(floors) * 3.2 + 1.2
        if not tagged:  # a measured roof beats a height worked out from floors or from a picture; a height someone wrote down stays
            m_ = roof(g)
            if m_ and k in RTOP: m_ = min(m_, RTOP[k] * 1.15 + 0.8)
            elif m_ and RHAS and k not in RUSE and BAREA[k] < 400 and m_ > np.interp(BAREA[k], [12, 45, 90, 200, 400], [6.5, 9.5, 12, 13.5, 15]):
                # The survey modelled the buildings here and not this one, and it reads taller than 99 in 100 measured buildings
                # of its size: that is a tree over a shed or a garage. It gets the usual height for its size instead.
                m_ = float(np.interp(BAREA[k], [12, 45, 90, 200, 400], [3.4, 5.2, 7.0, 7.6, 7.8]))
            if m_: h = m_
        hood = hood_at(x, n)
        if h is None:
            if re.search(r'windmill|lighthouse', nm, re.I): h = 21.0
            elif re.search(r'cathedral|church|abbey', nm + ' ' + bcls, re.I): h = 19.0
            elif re.search(r'castle', nm + ' ' + bcls, re.I): h = 16.0
            elif bcls in ('hospital', 'university', 'college', 'hotel'): h = 14.0
            elif bcls in ('industrial', 'warehouse', 'retail', 'supermarket', 'commercial'): h = 7.5 if BAREA[k] < 1200 else 9.5
            elif hood in TOWNS and BAREA[k] > 260: h = 9.8
            elif BAREA[k] < 45: h = 3.4
            elif BAREA[k] < 240: h = 6.8 + rnd01(x, n) * 2.2
            else: h = 8.0
        h = float(np.clip(h, 2.6, 120)); r = rnd01(x, n)
        zdk = on_deck(g, x, n, h)  # a bridge-keeper's house stands on the deck, not in the river under it
        if zdk is False: continue
        if zdk is not None: h = float(np.clip(float(height(x, n)) + h - zdk, 3.0, 6.0))
        lm = landmark(nm)
        if k in RSKIP and zdk is None: continue  # part of a building whose measured roof a neighbouring footprint carries
        if k in RUSE and zdk is None and not minh:
            # the surveyed roof, in place of the footprint pushed up to one height
            c = shapely.get_coordinates(g); z0 = float(height(c[:, 0], c[:, 1]).min()); h = float(np.clip(max(q_[4] for q_ in RUSE[k]), 2.6, 250))
            sty_name, tint = lm if lm else (style(hood, h, BAREA[k], bcls, sub or '', r, *parcel(x, n)), 0); sty = STY[sty_name]; tb = tint or roof_code(g, h)
            rec(*g.bounds, z0, z0 + h, nm)
            for q_ in RUSE[k]: v, t = roof_mesh(q_[1], q_[2], q_[3], z0); B.add(v, z0, sty, r, t, z0 + h, ox, on, tb)
            for p in polys(g): emit_mid(p, z0, z0 + (h if sty else h * .9), sty, r, tb)
            continue
        for p in polys(g):
            c = shapely.get_coordinates(p); z0 = float(height(c[:, 0], c[:, 1]).min()) if zdk is None else zdk; area = p.area
            sty_name, tint = lm if lm else (style(hood, h, area, bcls, sub or '', r, *parcel(x, n)), 0); tb = tint or roof_code(p, h)
            sty = STY[sty_name]; o = obb(p)
            if o is None: continue
            rec(*p.bounds, z0, z0 + h, nm)
            pitched = (sty in (0, 1, 3) and area < 500 and o[3] and area / o[3] > 0.58 and 4.0 < h < 14.5 and o[2] > 3.8 and tint == 0)
            if pitched:
                rise = min(o[2] * .38, h * .38, 3.6) * (0.65 + r * .35); rise = min(rise, max(1.0, h - 2.6)); hip = 0.0 if r < .65 else min(.28, o[2] / o[1] * .38)
                ps = p.simplify(0.6)
                if area / o[3] > 0.82: v, t = gable(o[0], z0, z0 + h - rise, z0 + h, hip)
                else:
                    v, t = extrude(ps if ps.geom_type == 'Polygon' and ps.is_valid else p, z0, z0 + h - rise); v1, t1 = gable(o[0] * .86 + o[0].mean(0) * .14, z0, z0 + h - rise - .1, z0 + h, hip, 0); t = np.concatenate([t, t1 + len(v)]); v = np.concatenate([v, v1])
                B.add(v, z0, sty, r, t, z0 + h, ox, on, tb)
            else:
                ps = p.simplify(0.35)
                if ps.geom_type != 'Polygon' or not ps.is_valid: ps = p
                v, t = extrude(ps, z0, z0 + h); B.add(v, z0, sty, r, t, z0 + h, ox, on, tb)
            emit_mid(p, z0, z0 + (h if sty else h * .9), sty, r, tb)

    out = None
    if B.n:
        nl = [''] * (len(names) + 1)
        for k, v in names.items(): nl[v] = k
        write(f'{OUT}/b/{tx}_{ty}.bin', {'names': nl}, {**B.secs(), 'info': np.clip(np.array(info), -32767, 32767).astype('i2')})
        if M.n: write(f'{OUT}/m/{tx}_{ty}.bin', {}, M.secs())
        out = (tx, ty, B.n, M.n)

    # ---- trees: OSM tree nodes + organic woodland/park canopy scatter
    pts_list = []
    for px, py, ph in OSM_TREES.get((tx, ty), []):
        pts_list.append((px - x0, py - n0, ph))
    canopy_hits = [k for k in ar_tree.query(bx, predicate='intersects') if AREAS[k][1] in CANOPY_DENSITY]
    if canopy_hits:
        kill = list(bld_geoms)
        kill += [shapely.intersection(ocean_parts[k], bx) for k in oc_tree.query(bx, predicate='intersects')]
        kill += [wt_geo[k] for k in wt_tree.query(bx, predicate='intersects')]
        kill += [ROADS[k][0].buffer(ROADS[k][3] / 2 + 2.5) for k in rd_tree.query(bx, predicate='intersects') if ROADS[k][1] <= 5]
        kill += [RUN[k][0].buffer(RUN[k][2] / 2 + 30) for k in rn_tree.query(bx, predicate='intersects')]
        kill += [RAILS[k][0].buffer(5) for k in rl_tree.query(bx, predicate='intersects')]
        kill += [AREAS[k][0] for k in ar_tree.query(bx, predicate='intersects') if AREAS[k][1] in ('aerodrome', 'pitch', 'apron', 'beach', 'parking')]
        T4 = Affine(4, 0, x0, 0, -4, n0 + TILE)
        bm = rasterize([(g, 1) for g in kill if not g.is_empty], out_shape=(250, 250), transform=T4, dtype='u1').astype(bool) if kill else np.zeros((250, 250), bool)
        rng = np.random.default_rng((tx + 500) * 1009 + ty + 500)
        for k in canopy_hits:
            poly, cls = AREAS[k]; step = CANOPY_DENSITY[cls]
            q = shapely.intersection(poly, bx)
            if q.is_empty or q.area < step * step * 0.4: continue
            shapely.prepare(q)
            bx0, bn0, bx1, bn1 = q.bounds
            xs = np.arange(bx0 + step * 0.5, bx1, step); ys = np.arange(bn0 + step * 0.5, bn1, step)
            if not len(xs) or not len(ys): continue
            gx_, gy_ = np.meshgrid(xs, ys); gx_, gy_ = gx_.ravel(), gy_.ravel()
            gx_ += rng.uniform(-step * 0.38, step * 0.38, len(gx_))
            gy_ += rng.uniform(-step * 0.38, step * 0.38, len(gy_))
            inside = shapely.contains_xy(q, gx_, gy_)
            gx_, gy_ = gx_[inside], gy_[inside]
            if not len(gx_): continue
            cc = np.clip(((gx_ - x0) / 4).astype(int), 0, 249)
            rr = np.clip(((n0 + TILE - gy_) / 4).astype(int), 0, 249)
            ok = ~bm[rr, cc]
            gx_, gy_ = gx_[ok], gy_[ok]
            for px, py in zip(gx_, gy_):
                th = (8.5 if cls == 'wood' else 6.5 if cls != 'scrub' else 4.2) + rng.uniform(0, 6.5 if cls == 'wood' else 4.0)
                pts_list.append((float(px - x0), float(py - n0), float(th)))
                if len(pts_list) >= 3200: break
            if len(pts_list) >= 3200: break

    pts = np.array(pts_list, 'f4') if pts_list else np.zeros((0, 3), 'f4')
    tr = np.zeros((len(pts), 4), 'i2')
    if len(pts):
        z = height(pts[:, 0] + x0, pts[:, 1] + n0)
        tr[:, 0] = np.clip(np.round((pts[:, 0] - 500) * Q), -32767, 32767)
        tr[:, 1] = np.clip(np.round(z * Q), -32767, 32767)
        tr[:, 2] = np.clip(np.round(-(pts[:, 1] - 500) * Q), -32767, 32767)
        tr[:, 3] = np.clip(np.round(pts[:, 2] * 10), 20, 350)
        tr = tr[np.random.default_rng((tx + 100) * 1000 + ty + 100).permutation(len(tr))]
    li = LIGHTS.get((tx, ty)); la = np.zeros((0, 4), 'i2')
    if li is not None and len(li):
        z = height(li[:, 0], li[:, 1]); la = np.zeros((len(li), 4), 'i2')
        # a lamp stands on the road it lights: on the deck of a bridge or on a raised street, not on the land beneath
        lpt = shapely.points(li[:, 0], li[:, 1]); a_, b_ = rd_tree.query_nearest(lpt, max_distance=14.0, all_matches=False)
        for i_, j_ in zip(a_, b_):
            j_ = int(j_)
            if ROADS[j_][1] <= 5 and float(shapely.distance(ROADS[j_][0], lpt[i_])) < ROADS[j_][3] / 2 + 3.0: z[i_] = max(float(z[i_]), road_z(j_, lpt[i_]))
        la[:, 0] = np.clip(np.round((li[:, 0] - ox) * Q), -32767, 32767)
        la[:, 1] = np.clip(np.round(z * Q), -32767, 32767)
        la[:, 2] = np.clip(np.round(-(li[:, 1] - on) * Q), -32767, 32767)
        la[:, 3] = li[:, 2]
    if len(tr) or len(la): write(f'{OUT}/t/{tx}_{ty}.bin', {}, {'t': tr if len(tr) else None, 'l': la if len(la) else None})
    keep = [t for t in tall if t[5] - t[1] > 10 or t[6] > 320]
    return (tx, ty, B.n, M.n, len(tr), len(la), keep)

def run(job):
    k, tx, ty = job
    try: return k, {'g': ground_tile, 'f': far_tile, 'b': building_tile}[k](tx, ty)
    except Exception: print('ERR', job, traceback.format_exc()[-900:], flush=True); return k, None

def drive_graph():
    """The streets as a graph for the simulated cars: where each one runs, how high, how many lanes, and which junctions
    have signals. Written as drive.json: nodes as [x, z, signal] and edges as [from, to, class, lanes, one way, width,
    stop signs at its ends, points as x, y, z], all in decimetres, x east and z south as the page draws them."""
    key = lambda p: (round(float(p[0]), 1), round(float(p[1]), 1)); nid, nodes, edges, deg = {}, [], [], collections.Counter()
    def node(p):
        k = key(p)
        if k not in nid: nid[k] = len(nodes); nodes.append([float(p[0]), float(p[1]), 0])
        return nid[k]
    eg = []; use = collections.Counter(); rt_round = STRtree(ROUND) if ROUND else None; nring, nrev = [0], [0]
    ok = lambda r: r[1] <= 5 and r[0].geom_type == 'LineString' and r[0].length >= 3
    for r in ROADS:
        if ok(r): use.update({key(p) for p in shapely.get_coordinates(r[0])[:, :2]})
    for k, r in enumerate(ROADS):
        g, cl, _, w, br, _, one, nl, _, link, _ = r
        if not ok(r): continue
        c0 = shapely.get_coordinates(g)[:, :2]; s0 = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(c0, axis=0).T))])
        # a street is cut wherever another one shares a point with it: those are its junctions, and cars turn there
        cut = [0] + [i for i in range(1, len(c0) - 1) if use[key(c0[i])] > 1] + [len(c0) - 1]
        for i0, i1 in zip(cut[:-1], cut[1:]):
            if s0[i1] - s0[i0] < 0.5: continue
            c = densify(c0[i0:i1 + 1], 20.0); sd = s0[i0] + np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(c, axis=0).T))])
            if ('r', k) in PROF: s_, _, z_ = PROF[('r', k)]; y = np.interp(sd, s_, z_) + 0.05
            else: y = height(c[:, 0], c[:, 1]) + lift_at(c[:, 0], c[:, 1], tangents(c)) + LAY
            ring = False
            if ROUND and len(c) > 1:
                seg = shapely.linestrings(c)
                if on_round(seg):
                    ring = True; m0, m1 = shapely.line_interpolate_point(seg, [0.4, 0.6], normalized=True); j = int(rt_round.nearest(shapely.centroid(seg)))
                    s_a, s_b = float(shapely.line_locate_point(ROUND[j], m0)), float(shapely.line_locate_point(ROUND[j], m1))
                    if s_b < s_a and s_a - s_b < 0.5 * ROUND[j].length: c = c[::-1]; y = y[::-1]; nrev[0] += 1
                    nring[0] += 1
            a, b = node(c[0]), node(c[-1]); deg[a] += 1; deg[b] += 1
            edges.append([a, b, int(cl), int(max(1, min(nl, 7))), int(bool(one) or ring), int(round(float(w) * 10)), 0, np.column_stack([c[:, 0], y, -c[:, 1]])]); eg.append(shapely.linestrings(c))
    f = GEO + '/osm/marks.pkl'; M = pickle.load(open(f, 'rb')) if os.path.exists(f) else {'signal': [], 'stop': []}
    xy = np.array([n[:2] for n in nodes]); big = np.array([i for i in range(len(nodes)) if deg[i] >= 3]); nsig = nstop = 0
    if len(big) and M['signal']:
        d, j = cKDTree(xy[big]).query(np.array(M['signal']))
        for dd, jj in zip(d, j):
            if dd < 30 and not nodes[big[jj]][2]: nodes[big[jj]][2] = 1; nsig += 1
    if M['stop'] and eg:
        et = STRtree(eg)
        for x, n, _ in M['stop']:
            pt = shapely.points(x, n)
            for i in et.query(pt.buffer(1.0), predicate='intersects'):
                sx = float(shapely.line_locate_point(eg[i], pt)); ll = eg[i].length
                if sx < min(40.0, ll / 2): edges[i][6] |= 1; nstop += 1
                elif ll - sx < min(40.0, ll / 2): edges[i][6] |= 2; nstop += 1
    # A city may know better than the map who stops where: misc/approaches.pkl lists the last metres of each street before a
    # junction with what its traffic faces there (1 nothing, 2 stop sign, 3 yield sign, 4 signal). Each is pinned to the
    # street it lies along and to the nearer end of it; a junction the list covers has a signal only if the list says so.
    ctl = [[0, 0] for _ in edges]; f = GEO + '/misc/approaches.pkl'; nap = 0
    if os.path.exists(f) and eg:
        et = STRtree(eg); seen = {}
        for x0, y0, x1, y1, code, *_ in pickle.load(open(f, 'rb')):
            m = shapely.points((x0 + x1) / 2, (y0 + y1) / 2); dx, dy = x1 - x0, y1 - y0; dl = math.hypot(dx, dy) or 1.0; best, bi, bs = 9.0, -1, 0.0
            for i in et.query(m.buffer(9.0), predicate='intersects'):
                d = float(shapely.distance(eg[i], m))
                if d >= best: continue
                sx = float(shapely.line_locate_point(eg[i], m)); pa, pb = shapely.get_coordinates(shapely.line_interpolate_point(eg[i], [max(0.0, sx - 3), min(eg[i].length, sx + 3)]))
                tl = math.hypot(*(pb - pa)) or 1.0
                if abs(((pb[0] - pa[0]) * dx + (pb[1] - pa[1]) * dy) / (tl * dl)) > 0.8: best, bi, bs = d, int(i), sx
            if bi < 0: continue
            ll = eg[bi].length; end = 0 if bs < ll / 2 else 1
            if (bs if end == 0 else ll - bs) > 60: continue
            ctl[bi][end] = int(code); nd = edges[bi][end]; seen.setdefault(nd, set()).add(int(code)); nap += 1
        for nd, codes in seen.items():
            if deg[nd] >= 3: nodes[nd][2] = 1 if 4 in codes else 0
        log('junction approaches placed', nap, 'at', len(seen), 'junctions;', sum(1 for nd, c in seen.items() if 4 in c and deg[nd] >= 3), 'with signals')
    q = lambda v: int(round(float(v) * 10))
    out = {'n': [[q(x), q(-n), s_] for x, n, s_ in nodes], 'e': [e[:7] + [[q(v) for v in e[7].ravel()], c] for e, c in zip(edges, ctl)]}
    json.dump(out, open(f'{OUT}/drive.json', 'w'), separators=(',', ':'))
    log('drive graph', len(nodes), 'nodes', len(edges), 'streets', nsig, 'signals', nstop, 'stop signs', nring[0], 'roundabout pieces', nrev[0], 'turned round')

if __name__ == '__main__':
    banks = []  # roads lifted near bridges, so that buses ride them too
    if APP['tree'] is not None:
        for r in ROADS:
            if r[4] or r[1] > 5 or r[0].length < 1: continue
            q = shapely.get_coordinates(shapely.line_interpolate_point(r[0], np.linspace(0, r[0].length, max(2, int(r[0].length / 8) + 1)))); lf = lift_at(q[:, 0], q[:, 1], tangents(q))
            if float(lf.max()) > 0.3: banks.append(('r', q, height(q[:, 0], q[:, 1]) + lf + LAY))
        for r in RAILS:
            if r[2] or r[3] or r[0].geom_type != 'LineString' or r[0].length < 1: continue
            q = shapely.get_coordinates(shapely.line_interpolate_point(r[0], np.linspace(0, r[0].length, max(2, int(r[0].length / 8) + 1)))); lf = lift_at(q[:, 0], q[:, 1], tangents(q))
            if float(lf.max()) > 0.3: banks.append(('t', q, height(q[:, 0], q[:, 1]) + lf + LAY))
    pickle.dump([(k[0], v[1], v[2]) for k, v in PROF.items() if k[0] == 't' or ROADS[k[1]][1] <= 5] + banks, open(GEO + '/ras/decks.pkl', 'wb'))  # for shapes.py: route lines ride the decks of roads and railways
    drive_graph()
    jobs = []
    rng = [(tx, ty) for tx in range(TX0, TX1 + 1) for ty in range(TY0, TY1 + 1)]
    if ONLY == 'core': rng = [(x, y) for x, y in rng if -14 <= x <= 14 and -12 <= y <= 12]
    jobs += [('b', *t) for t in rng] + [('g', *t) for t in rng]
    fr = sorted({(math.floor(x / 4), math.floor(y / 4)) for x, y in rng}); jobs += [('f', *t) for t in fr]
    jobs.sort(key=lambda j: (abs(j[1]) + abs(j[2])) * (4 if j[0] == 'f' else 1))
    man = {'g': [], 'f': [], 'b': [], 'm': [], 'l': [], 't': []}; far = collections.defaultdict(list); tot = collections.Counter()
    ncpu = min(16, max(4, (os.cpu_count() or 8) - 1))
    with Pool(ncpu) as p:
        for c, (k, r) in enumerate(p.imap_unordered(run, jobs, chunksize=2)):
            if c % 500 == 0: log(c, '/', len(jobs), dict(tot))
            if r is None: continue
            if k == 'g': man['g'].append(r[:2]); tot['gbase'] += r[2]; tot['gover'] += r[3]
            elif k == 'f': man['f'].append(r[:2]); tot['fover'] += r[3]
            else:
                tx, ty, bn, mn, tn, ln, keep = r; tot['bv'] += bn; tot['mv'] += mn; tot['trees'] += tn; tot['lamps'] += ln
                if bn: man['b'].append((tx, ty))
                if mn: man['m'].append((tx, ty))
                if tn or ln: man['t'].append((tx, ty))
                far[(math.floor(tx / 4), math.floor(ty / 4))] += keep
    for (tx, ty), items in far.items():
        B = BMesh(); ox, on = tx * 4000 + 2000, ty * 4000 + 2000
        for v, z0, sty, r, i, top, a, tint in items: B.add(v, z0, sty, r, i, top, ox, on, tint)
        if B.n: write(f'{OUT}/l/{tx}_{ty}.bin', {}, B.secs()); man['l'].append((tx, ty)); tot['lv'] += B.n
    # A place always has buildings. Zero vertices means the Overture clip or the frame transform is
    # wrong, and an empty city ships silently otherwise.
    if not tot['bv']:
        raise SystemExit('bake produced no building vertices: check the Overture clip against geo.py')
    HG16 = np.round(HG * Q).astype('<i2')
    open(f'{OUT}/height.bin.gz', 'wb').write(gzip.compress(HG16.tobytes(), 6))
    places = [dict(n=n, k=k, x=round(x), y=round(y)) for x, y, k, n, pop in L['place'] if k in ('city', 'town', 'suburb', 'neighbourhood', 'village', 'hamlet', 'quarter', 'island', 'islet', 'locality', 'square')]
    poi = [dict(n=n, k=f'{k}={v}', x=round(x), y=round(y), a=round(a), w=1 if wd else 0) for x, y, k, v, n, wd, a, oid in L['poi'] if X0 < x < X1 and N0 < y < N1]
    hd = [dict(n=n, x=round(g.representative_point().x), y=round(g.representative_point().y), a=round(g.area), r=[[round(a), round(b)] for a, b in max(polys(g), key=lambda p: p.area).simplify(12).exterior.coords]) for n, g in HOODS]
    st = {}
    for g, c, m, w, br, ly, one, nl, name, link, _lit in ROADS:
        if name and c <= 5:
            p = g.interpolate(.5, normalized=True); k = (name, round(p.x / 2500), round(p.y / 2500))
            if k not in st or g.length > st[k][2]: st[k] = (round(p.x), round(p.y), g.length)
    json.dump(dict(lat0=LAT0, lon0=LON0, mLat=M_LAT, mLon=M_LON, tile=TILE, cell=CELL, gx0=GX0, gn0=GN0, gw=GW, gh=GH, mats=list(MAT), styles=list(STY), tiles=man, hoods=hd, built=time.strftime('%Y-%m-%d'), city=CITY_ID), open(f'{OUT}/meta.json', 'w'), separators=(',', ':'))
    json.dump(dict(places=places, poi=poi, streets=[[k[0], v[0], v[1]] for k, v in st.items()]), open(f'{OUT}/places.json', 'w'), separators=(',', ':'))
    log('done', dict(tot), {k: len(v) for k, v in man.items()})
