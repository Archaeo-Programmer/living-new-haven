"""Connecticut's 2023 statewide LiDAR, for the city's own frame.

Two public image services at CT ECO (UConn and the state) are read for the baked area:
  MaxSurfaceHeight_2023   the highest surface the laser met: roofs, bridge decks, treetops (about 1.2 m pixels)
  Statewide2023           bare ground (2 ft pixels)
Both are in feet. The script asks for them already in latitude and longitude, cut to the city's 2 m grid, so nothing
has to be reprojected here. It writes, in the folder given:
  ras/hag2.npy         height above ground, 2 m cells, uint16 decimetres, 65535 where unknown (the layout Boston uses)
  ras/dtm10_2023.npy   ground height, 10 m cells, float32 metres, NaN where unknown
The downloaded pieces are kept in lidar/ so an interrupted run carries on where it stopped.

The surface service fills a request from only the first few of its source tiles and returns plain zeros for the rest,
with no error. So that layer is asked for in small pieces, and any piece that still comes back with zeros over land
is asked for again in quarters.

  python fetch_lidar.py <downloads folder>
"""
import io, os, re, sys, time, warnings, numpy as np, requests
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', 'tools', 'bake'))
from geo import *

SERVICE = 'https://cteco.uconn.edu/ctraster/rest/services/elevation/'
LAYERS = {'dsm': ('MaxSurfaceHeight_2023', 'RSP_NearestNeighbor'), 'dem': ('Statewide2023', 'RSP_BilinearInterpolation')}
FT = 0.3048006096  # US survey foot
RES = 2
X_END, N_END = (TX1 + 1) * TILE, (TY1 + 1) * TILE
W, H = int((X_END - GX0) / RES), int((N_END - GN0) / RES)
CW, CH = 2500, 2000  # one request for the ground: 5 km by 4 km, inside the services' limit of 15000 by 4100 pixels
SMALLEST = 250       # a surface piece is not quartered below this many cells a side

def chunks():
    for r0 in range(0, H, CH):
        for c0 in range(0, W, CW): yield c0, r0, min(CW, W - c0), min(CH, H - r0)

def export(layer, c0, r0, w, h):
    """One piece of one layer as TIFF bytes: w by h cells of the city's 2 m grid, top row furthest north."""
    name, interp = LAYERS[layer]
    lon0, lat1 = inv(GX0 + c0 * RES, N_END - r0 * RES); lon1, lat0 = inv(GX0 + (c0 + w) * RES, N_END - (r0 + h) * RES)
    q = dict(bbox=f'{float(lon0)},{float(lat0)},{float(lon1)},{float(lat1)}', bboxSR=4326, imageSR=4326, size=f'{w},{h}', format='tiff', pixelType='F32', interpolation=interp, compression='LZ77', adjustAspectRatio='false', f='image')  # without adjustAspectRatio=false the service widens the box to make its pixels square in degrees
    for attempt in range(4):
        try:
            r = requests.get(SERVICE + name + '/ImageServer/exportImage', params=q, headers={'User-Agent': 'open-data-client/1.0'}, timeout=300)
            if r.status_code == 200 and r.content[:2] in (b'II', b'MM'): return r.content
            err = f'HTTP {r.status_code} {r.content[:120]!r}'
        except requests.RequestException as e: err = str(e)
        if attempt == 3: raise RuntimeError(f'{name} piece at {c0},{r0}: {err}')
        time.sleep(5 * (attempt + 1))

def metres(tif, w, h):
    """TIFF bytes to float32 metres, NaN where the service had no value."""
    import rasterio
    with rasterio.open(io.BytesIO(tif)) as r:
        a = r.read(1).astype('f4'); nd = r.nodata
    if a.shape != (h, w): raise RuntimeError(f'piece came back {a.shape}, wanted {(h, w)}')
    bad = ~np.isfinite(a) | (a < -500) | (a > 5000)  # feet; Connecticut runs from the sea to about 2,400 ft
    if nd is not None: bad |= a == nd
    return np.where(bad, np.nan, a * FT).astype('f4')

def piece(G, layer, c0, r0, w, h, name=None):
    p = f'{G}/lidar/{name or f"{layer}_{c0}_{r0}"}.tif'
    if not (os.path.exists(p) and os.path.getsize(p) > 1000):
        tif = export(layer, c0, r0, w, h)
        with open(p + '.part', 'wb') as f: f.write(tif)
        os.replace(p + '.part', p); time.sleep(0.5)  # one request at a time, with a pause: this is somebody else's server
    return metres(open(p, 'rb').read(), w, h)

def holes(dsm, dem): return (dsm == 0) & (np.abs(dem) > 0.05)  # a zero where the ground is not at zero is a piece of the picture the service left out

def surface(G, c0, r0, w, h, dem, count):
    """The surface layer over a window of the grid, in metres, NaN where the service would not give it."""
    name = f'dsm_{c0}_{r0}_{w}x{h}'; dsm = piece(G, 'dsm', c0, r0, w, h, name); count[0] += 1
    if holes(dsm, dem).mean() > 0.002 and min(w, h) >= 2 * SMALLEST:
        os.remove(f'{G}/lidar/{name}.tif'); w2, h2 = w // 2, h // 2
        for dc, dr, ww, hh in ((0, 0, w2, h2), (w2, 0, w - w2, h2), (0, h2, w2, h - h2), (w2, h2, w - w2, h - h2)):
            dsm[dr:dr + hh, dc:dc + ww] = surface(G, c0 + dc, r0 + dr, ww, hh, dem[dr:dr + hh, dc:dc + ww], count)
        return dsm
    dsm[holes(dsm, dem)] = np.nan
    return dsm

def main(G):
    os.makedirs(G + '/lidar', exist_ok=True); os.makedirs(G + '/ras', exist_ok=True)
    for f in os.listdir(G + '/lidar'):
        if re.fullmatch(r'dsm_\d+_\d+\.tif', f): os.remove(f'{G}/lidar/{f}')  # surface pieces from the first version of this script: half of each is zeros
    todo = list(chunks()); t0 = time.time(); count = [0]
    print(f'lidar: {W} x {H} cells at {RES} m, {len(todo)} pieces of ground, the surface in quarters of those or smaller', flush=True)
    hag = np.lib.format.open_memmap(G + '/ras/hag2.npy.part', mode='w+', dtype='u2', shape=(H, W)); hag[:] = 65535
    dtm = np.full((H * RES // 10, W * RES // 10), np.nan, 'f4'); k = 10 // RES; land = bare = 0
    for i, (c0, r0, w, h) in enumerate(todo):
        dem = piece(G, 'dem', c0, r0, w, h); dsm = np.empty_like(dem); w2, h2 = w // 2, h // 2
        for dc, dr, ww, hh in ((0, 0, w2, h2), (w2, 0, w - w2, h2), (0, h2, w2, h - h2), (w2, h2, w - w2, h - h2)):
            dsm[dr:dr + hh, dc:dc + ww] = surface(G, c0 + dc, r0 + dr, ww, hh, dem[dr:dr + hh, dc:dc + ww], count)
        d = dsm - dem; ok = np.isfinite(d)
        hag[r0:r0 + h, c0:c0 + w] = np.where(ok, np.clip(np.where(ok, d, 0), 0, 600) * 10, 65535).astype('u2')
        with np.errstate(all='ignore'), warnings.catch_warnings():
            warnings.simplefilter('ignore')
            dtm[r0 // k:(r0 + h) // k, c0 // k:(c0 + w) // k] = np.nanmean(dem[:h // k * k, :w // k * k].reshape(h // k, k, w // k, k), axis=(1, 3))
            # the check the first version lacked: 250 m squares of land with nothing at all standing on them should be rare
            B = 125; hb, wb = h // B, w // B; top = np.nanmax(np.where(ok, d, np.nan)[:hb * B, :wb * B].reshape(hb, B, wb, B), axis=(1, 3)); dry = np.nanmean(dem[:hb * B, :wb * B].reshape(hb, B, wb, B), axis=(1, 3)) > 0.5
            land += int(dry.sum()); bare += int((dry & ~(top > 2.5)).sum())
        print(f'lidar: piece {i + 1}/{len(todo)}  known {ok.mean():.0%}  {count[0]} surface requests so far  {time.time() - t0:.0f} s', flush=True)
    hag.flush(); known = float((hag[::10, ::10] != 65535).mean()); del hag; empty = bare / max(land, 1)
    print(f'lidar: {known:.0%} of cells known; {empty:.0%} of the 250 m squares of land have nothing over 2.5 m on them', flush=True)
    if known < 0.2 or empty > 0.3: raise RuntimeError('the surface layer looks incomplete: not keeping the result')
    np.save(G + '/ras/dtm10_2023.npy', dtm); os.replace(G + '/ras/hag2.npy.part', G + '/ras/hag2.npy')
    open(G + '/lidar/v2', 'w').write('fetched by the second version of fetch_lidar.py\n')
    print('lidar: saved ras/hag2.npy and ras/dtm10_2023.npy', flush=True)

if __name__ == '__main__': main(sys.argv[1])
