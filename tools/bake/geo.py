"""Local metric frame shared with shared/geo.ts. x = east, n = north, metres from the city's centre.
The place comes from cities/<CITY>/city.json, the same file the app reads."""
import json, math, os, numpy as np
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
CITY_ID = os.environ.get('CITY') or 'boston'
CITY_DIR = os.path.join(ROOT, 'cities', CITY_ID)
CITY = json.load(open(os.path.join(CITY_DIR, 'city.json'), encoding='utf8'))
LAT0, LON0 = CITY['center']['lat'], CITY['center']['lon']
_p = math.radians(LAT0)
M_LAT = 111132.954 - 559.822 * math.cos(2 * _p) + 1.175 * math.cos(4 * _p)
M_LON = 111412.84 * math.cos(_p) - 93.5 * math.cos(3 * _p) + 0.118 * math.cos(5 * _p)
S, W, N, E = (CITY['bounds'][k] for k in ('south', 'west', 'north', 'east'))
TILE = 1000
def fwd(lon, lat): return (np.asarray(lon) - LON0) * M_LON, (np.asarray(lat) - LAT0) * M_LAT
def inv(x, n): return np.asarray(x) / M_LON + LON0, np.asarray(n) / M_LAT + LAT0
def to_local(geom):
    import shapely
    return shapely.transform(geom, lambda c: np.column_stack(fwd(c[:, 0], c[:, 1])))
X0, N0 = (float(v) for v in fwd(W, S)); X1, N1 = (float(v) for v in fwd(E, N))
TX0, TY0, TX1, TY1 = math.floor(X0 / TILE), math.floor(N0 / TILE), math.floor(X1 / TILE), math.floor(N1 / TILE)
# global height grid: 32 cells per tile (31 m), or what the city's bake.json asks for in "landCells" (64 gives 16 m:
# banks, cuttings and bridge approaches hold their shape better, for ground tiles about three times the size)
_bj = os.path.join(CITY_DIR, 'bake.json')
LAND_CELLS = int(os.environ.get('LAND_CELLS') or (json.load(open(_bj, encoding='utf8')).get('landCells', 32) if os.path.exists(_bj) else 32))
CELL = TILE / LAND_CELLS
GX0, GN0 = TX0 * TILE, TY0 * TILE
GW, GH = (TX1 - TX0 + 1) * LAND_CELLS + 1, (TY1 - TY0 + 1) * LAND_CELLS + 1
