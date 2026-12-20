"""Night-time brightness for the baked area, used to decide which streets get street lamps.

SupR-NTL (MindEarth, 2026; CC BY 4.0; https://doi.org/10.5281/zenodo.24776933) is a worldwide picture of night lights
for 2025 on a grid of about 137 m, made by a neural network from NASA's Black Marble satellite record with Sentinel-2
images as a guide. It is an estimate, not a survey of lamps: it shows which districts and roads are lit, not where a
pole stands. Its makers say to treat values under 5 with caution. The year is fixed here so a later release does not
change the bake.

It writes, in the folder given:
  ras/ntl.npy    brightness, float32, rows north to south, columns west to east, 0 where dark or unknown
  ras/ntl.json   the longitude and latitude of the first and last column and row centres

  python fetch_ntl.py <downloads folder>
"""
import json, os, sys, numpy as np
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', 'tools', 'bake'))
from geo import CITY

YEAR = '2025-01-01'
def main(G):
    import xarray as xr
    from obstore.store import S3Store
    from zarr.storage import ObjectStore
    b = CITY['bounds']; pad = 0.004
    s3 = S3Store('eu-central-1.opendata.source.coop', prefix='mindearth/supr-ntl/supr-ntl-world.zarr', region='eu-central-1', skip_signature=True)
    a = xr.open_zarr(ObjectStore(s3, read_only=True), group='0', consolidated=False)['me-DNB'].sel(time=YEAR)
    a = a.sel(x=slice(b['west'] - pad, b['east'] + pad), y=slice(b['north'] + pad, b['south'] - pad)).load()
    v = np.nan_to_num(a.values.astype('f4')); x, y = a.x.values, a.y.values
    if v.ndim != 2 or v.shape[0] < 4 or v.shape[1] < 4: raise SystemExit('night lights: the window came back empty')
    os.makedirs(G + '/ras', exist_ok=True)
    np.save(G + '/ras/ntl.npy', v)
    json.dump({'lon': [float(x[0]), float(x[-1])], 'lat': [float(y[0]), float(y[-1])], 'year': YEAR[:4], 'source': 'SupR-NTL, MindEarth, CC BY 4.0'}, open(G + '/ras/ntl.json', 'w'))
    print('night lights: %d x %d cells, %.0f%% lit above 5, brightest %.0f' % (v.shape[1], v.shape[0], 100 * (v > 5).mean(), v.max()))

if __name__ == '__main__': main(sys.argv[1])
