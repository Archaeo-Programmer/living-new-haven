"""Transit lines with elevation, from the GTFS files the city lists in bake.json -> city/shapes.json

bake.json:  "gtfs": ["https://.../gtfs.zip", ...]   (tools/bake/world.sh downloads them to .geo/<city>/misc/gtfs_<n>.zip)
Rail, metro and tram routes are keyed by route_id, buses by their short name: a vehicle feed that reports the same
route_id has its trains drawn on these lines."""
import sys, os, re, json, csv, io, zipfile, gzip, pickle, collections, numpy as np, shapely
from shapely.geometry import box
from scipy import ndimage
sys.path.insert(0, __file__.rsplit('/', 1)[0])
from geo import *

GEO, OUT = sys.argv[1:3]
_h = gzip.open(OUT + '/height.bin.gz').read()
if _h[:4] == b'LBH2':
    _n = GH * GW
    _z = np.frombuffer(_h, 'u1', _n, 4).astype('i4') | (np.frombuffer(_h, 'u1', _n, 4 + _n).astype('i4') << 8)
    _d = ((_z >> 1) ^ -(_z & 1)).astype('i2').astype('i4')
    HG = np.cumsum(np.cumsum(_d).astype('i2').astype('i4').reshape(GH, GW), axis=1).astype('i2') / 16
else:
    HG = np.frombuffer(_h, '<i2').reshape(GH, GW) / 16

def height(x, n):
    fx = np.clip((np.asarray(x) - GX0) / CELL, 0, GW - 1.001)
    fn = np.clip((np.asarray(n) - GN0) / CELL, 0, GH - 1.001)
    i, j = fx.astype(int), fn.astype(int); a, b = fx - i, fn - j
    return (HG[j, i] * (1 - a) + HG[j, i + 1] * a) * (1 - b) + (HG[j + 1, i] * (1 - a) + HG[j + 1, i + 1] * a) * b

LIMIT = box(X0 - 2000, N0 - 2000, X1 + 2000, N1 + 2000)
rail, bus = {}, {}

# Bridge decks at the heights bake.py gave them. A route line rides the decks it runs along, so a train or a bus
# crosses a bridge on top of it and not on the land underneath.
DECKS = {'r': [], 't': []}
if os.path.exists(GEO + '/ras/decks.pkl'):
    for _tag, _p, _z in pickle.load(open(GEO + '/ras/decks.pkl', 'rb')):
        if len(_p) > 1: DECKS[_tag].append((shapely.LineString(_p), np.asarray(_p, float), np.asarray(_z, float)))
DTREE = {t: shapely.STRtree([d[0] for d in v]) if v else None for t, v in DECKS.items()}
def on_decks(g, tag, lift, reach=10.0):
    """(distances along g, heights there) at the points where g runs along a deck of this kind, in order"""
    out = []
    if DTREE[tag] is not None:
        for j in DTREE[tag].query(g, predicate='dwithin', distance=reach):
            d, p, z = DECKS[tag][j]; pts = shapely.points(p); sd = shapely.line_locate_point(g, pts); ok = shapely.distance(pts, g) < reach
            # only where the two run the same way: a line that merely crosses a deck stays on its own level
            a = shapely.get_coordinates(shapely.line_interpolate_point(g, np.clip(sd + 4, 0, g.length))) - shapely.get_coordinates(shapely.line_interpolate_point(g, np.clip(sd - 4, 0, g.length)))
            b = np.gradient(p, axis=0); ok &= np.abs((a * b).sum(1)) > 0.8 * (np.linalg.norm(a, axis=1) * np.linalg.norm(b, axis=1) + 1e-9)
            out += [(float(si), float(zi) + lift) for si, zi in zip(sd[ok], z[ok])]
    out.sort(); return np.array([o[0] for o in out]), np.array([o[1] for o in out])

def clip_ls(g):
    r = shapely.intersection(g, LIMIT)
    for p in shapely.get_parts(r):
        if p.geom_type == 'LineString' and p.length > 80:
            yield p
        elif p.geom_type in ('MultiLineString', 'GeometryCollection'):
            yield from clip_ls(p)

# GTFS route_type (basic and extended) -> how the line is drawn. Ferries and cable cars are left to their positions.
def kind(t):
    t = int(t or 3)
    if t in (0, 5, 12) or 900 <= t < 1000: return 'lightrail'
    if t == 1 or 400 <= t < 500: return 'subway'
    if t == 2 or 100 <= t < 200: return 'commuter'
    if t in (3, 11) or 200 <= t < 300 or 700 <= t < 900: return 'bus'
    return None
DEFAULT = dict(lightrail='#2a9d5c', subway='#d1495b', commuter='#7a5ea8')

def load_gtfs(zip_path):
    if not os.path.exists(zip_path): return
    z = zipfile.ZipFile(zip_path)
    if 'shapes.txt' not in z.namelist(): print('no shapes.txt in', zip_path, flush=True); return
    rd = lambda f: csv.DictReader(io.TextIOWrapper(z.open(f), 'utf-8-sig'))
    routes = {r['route_id']: r for r in rd('routes.txt')}
    # Rail: the most used shape per (route, direction). Buses: every variant, most used first, because a bus route often
    # has a dozen patterns and a bus on a pattern with no line cannot be kept on its streets (see the cover test below).
    by_rd = collections.defaultdict(collections.Counter)
    for t in rd('trips.txt'):
        sid = t.get('shape_id')
        if not sid or t['route_id'] not in routes: continue
        r = routes[t['route_id']]
        if not kind(r.get('route_type')): continue
        key = (r.get('route_short_name') or r.get('route_long_name') or t['route_id'], t.get('direction_id') or '0', t['route_id'])
        by_rd[key][sid] += 1
    want = collections.defaultdict(list); rank = collections.Counter()
    for (rname, d, rid), cnt in by_rd.items():
        is_bus = kind(routes[rid].get('route_type')) == 'bus'
        for sid, n in cnt.most_common(40 if is_bus else 1):
            want[sid].append((rname, int(d) if d.isdigit() else 0, rid)); rank[sid] = max(rank[sid], n)

    pts = collections.defaultdict(list)
    for r in rd('shapes.txt'):
        sid = r['shape_id']
        if sid in want:
            pts[sid].append((int(r['shape_pt_sequence']), float(r['shape_pt_lon']), float(r['shape_pt_lat'])))

    seen = collections.defaultdict(list); cover = {}
    for sid, v in sorted(pts.items(), key=lambda kv: -rank[kv[0]]):
        if len(v) < 2: continue
        a = np.array(sorted(v))
        # quick bbox reject in degrees
        if a[:, 1].max() < W - 0.05 or a[:, 1].min() > E + 0.05 or a[:, 2].max() < S - 0.05 or a[:, 2].min() > N + 0.05:
            continue
        x, n = fwd(a[:, 1], a[:, 2])
        raw = shapely.LineString(np.column_stack([x, n]))
        for seg in clip_ls(raw):
            g = seg.simplify(4)
            for rname, d, rid in want[sid]:
                r = routes[rid]; mode = kind(r.get('route_type'))
                if mode == 'bus':
                    # a variant earns a line only for the streets no earlier line of this route and direction runs along
                    c = cover.get((rname, d))
                    if c is not None and (len(seen[rname, d]) >= 16 or shapely.difference(g, c).length < 120): continue
                    cover[rname, d] = g.buffer(30) if c is None else shapely.union(c, g.buffer(30))
                elif any(g.hausdorff_distance(o) < 40 for o in seen[rname, d]) or len(seen[rname, d]) >= 3:
                    continue
                seen[rname, d].append(g)
                if mode != 'bus':
                    m = max(2, int(g.length / 40) + 1)
                    p = shapely.get_coordinates(shapely.line_interpolate_point(g, np.linspace(0, g.length, m)))
                    yy = ndimage.gaussian_filter1d(height(p[:, 0], p[:, 1]) + 0.4, 1.5, mode='nearest')
                    ds, dz = on_decks(g, 't', 0.4, 12.0)
                    if len(ds):
                        sd = np.linspace(0, g.length, m); keep = np.array([np.min(np.abs(ds - v)) > 6 for v in sd])
                        S_ = np.concatenate([sd[keep], ds]); Y = np.concatenate([yy[keep], np.maximum(dz, np.interp(ds, sd, yy))]); o = np.argsort(S_); S_, Y = S_[o], Y[o]
                        u = np.concatenate([[True], np.diff(S_) > 1.0]); S_, Y = S_[u], Y[u]; lo = np.interp(S_, sd, yy); dd = np.diff(S_) * 0.06
                        # a train climbs gently: where the line meets a deck part-way along, it rises to it and does not jump
                        for i in range(1, len(Y)): Y[i] = min(Y[i], Y[i - 1] + dd[i - 1])
                        for i in range(len(Y) - 2, -1, -1): Y[i] = min(Y[i], Y[i + 1] + dd[i])
                        yy = np.maximum(Y, lo); p = shapely.get_coordinates(shapely.line_interpolate_point(g, S_))
                    col = '#' + r['route_color'] if re.fullmatch(r'[0-9A-Fa-f]{6}', r.get('route_color') or '') else DEFAULT[mode]
                    R = rail.setdefault(rid, dict(color=col, name=r.get('route_long_name') or r.get('route_short_name') or rid, type=mode, lines=[]))
                    R['lines'].append([round(float(val), 1) for row in zip(p[:, 0], -p[:, 1], yy, np.zeros(len(p), int)) for val in row])
                else:
                    coords = shapely.get_coordinates(g)
                    L_ = []; ds, dz = on_decks(g, 'r', 0.3)
                    if len(ds):
                        sv = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(coords, axis=0).T))]); i = np.searchsorted(ds, sv)
                        # a corner of the line between two deck points close on either side is on the deck too
                        mid = (i > 0) & (i < len(ds)) & (sv - ds[np.clip(i - 1, 0, len(ds) - 1)] < 16) & (ds[np.clip(i, 0, len(ds) - 1)] - sv < 16)
                        S_ = np.concatenate([sv, ds]); Y = np.concatenate([np.where(mid, np.interp(sv, ds, dz), -1), dz]); o = np.argsort(S_, kind='stable'); S_, Y = S_[o], Y[o]
                        u = np.concatenate([[True], np.diff(S_) > 1.0]); S_, Y = S_[u], Y[u]; coords = shapely.get_coordinates(shapely.line_interpolate_point(g, S_))
                        for (cx, cy), y in zip(coords, Y): L_ += [int(round(cx)), int(round(-cy)), round(float(y), 1) if y >= 0 else -1]
                        coords = []
                    for cx, cy in coords:
                        L_ += [int(round(cx)), int(round(-cy)), -1]
                    bus.setdefault(rname, []).append([d] + L_)

import glob
for f in sorted(glob.glob(GEO + '/misc/gtfs_*.zip')): load_gtfs(f)

json.dump(dict(rail=rail, bus=bus), open(OUT + '/shapes.json', 'w'), separators=(',', ':'))
print('shapes baked:', len(rail), 'rail routes,', len(bus), 'bus routes', flush=True)
