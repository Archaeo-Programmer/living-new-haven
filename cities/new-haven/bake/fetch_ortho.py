"""The colour of the ground and the roofs from above: Connecticut's 2023 statewide aerial photograph (CT GIS Office, served by CT ECO).

The bake gives each building a roof colour by rule. With this file it can use the colour the roof really has in the
state's spring 2023 photograph: the middle value of the pixels that fall on the building. The photograph is read at
2 m a pixel on the same grid as the LiDAR heights (ras/hag2.npy), so the bake can tell roof pixels from ground.

Writes $G/ras/ortho2.npy: uint8, rows from the north, (rows, columns, 3) red green blue; 0,0,0 where nothing came back.
About 45 requests and 60 MB read once; the file kept is about 630 MB, in the ignored cache.

usage: fetch_ortho.py <geo folder>
"""
import io, os, sys, time, numpy as np, requests
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', 'tools', 'bake'))
from geo import *

URL = 'https://cteco.uconn.edu/ctraster/rest/services/images/Ortho_2023/ImageServer/exportImage'
RES = 2
X_END, N_END = (TX1 + 1) * TILE, (TY1 + 1) * TILE
W, H = int((X_END - GX0) / RES), int((N_END - GN0) / RES)
CW, CH = 2500, 2000  # one request: 5 km by 4 km, inside the service's limit of 15000 by 4100 pixels
G = sys.argv[1]; os.makedirs(G + '/ras', exist_ok=True); t0 = time.time()
def log(*a): print('ortho:', *a, f'{time.time() - t0:.0f} s', flush=True)

def export(c0, r0, w, h):
    lon0, lat1 = inv(GX0 + c0 * RES, N_END - r0 * RES); lon1, lat0 = inv(GX0 + (c0 + w) * RES, N_END - (r0 + h) * RES)
    q = dict(bbox=f'{float(lon0)},{float(lat0)},{float(lon1)},{float(lat1)}', bboxSR=4326, imageSR=4326, size=f'{w},{h}', format='jpg', bandIds='0,1,2', compressionQuality=90,
             interpolation='RSP_BilinearInterpolation', adjustAspectRatio='false', f='image')
    for attempt in range(4):
        try:
            r = requests.get(URL, params=q, headers={'User-Agent': 'open-data-client/1.0'}, timeout=300)
            if r.status_code == 200 and r.content[:2] == b'\xff\xd8': return r.content
            err = f'HTTP {r.status_code} {r.content[:120]!r}'
        except requests.RequestException as e: err = str(e)
        if attempt == 3: raise RuntimeError(f'piece at {c0},{r0}: {err}')
        time.sleep(5 * (attempt + 1))

def pixels(jpg, w, h):
    import rasterio, warnings
    with warnings.catch_warnings():
        warnings.simplefilter('ignore')
        with rasterio.open(io.BytesIO(jpg)) as r: a = r.read()
    if a.shape[0] < 3 or a.shape[1:] != (h, w): raise RuntimeError(f'piece came back {a.shape}, wanted 3 by {(h, w)}')
    return np.moveaxis(a[:3], 0, 2).astype('u1')

out = np.lib.format.open_memmap(G + '/ras/ortho2.npy.part', mode='w+', dtype='u1', shape=(H, W, 3))
todo = [(c0, r0, min(CW, W - c0), min(CH, H - r0)) for r0 in range(0, H, CH) for c0 in range(0, W, CW)]
log(f'{W} x {H} pixels at {RES} m in {len(todo)} pieces')
for i, (c0, r0, w, h) in enumerate(todo):
    out[r0:r0 + h, c0:c0 + w] = pixels(export(c0, r0, w, h), w, h)
    if (i + 1) % 6 == 0 or i + 1 == len(todo): log(f'piece {i + 1}/{len(todo)}')
    time.sleep(0.5)
seen = float((out[::8, ::8].max(axis=2) > 0).mean())
out.flush(); del out
os.replace(G + '/ras/ortho2.npy.part', G + '/ras/ortho2.npy')
log(f'saved ras/ortho2.npy; {seen:.0%} of the area has a picture')
