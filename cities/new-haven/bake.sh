#!/bin/sh
# New Haven's recipe: the worldwide bake, with Connecticut's 2023 statewide LiDAR fetched first.
# Run through `npm run bake` (tools/bake.sh), which sets CITY, ROOT, G (downloads) and OUT (tiles).
# The LiDAR step downloads about 1.5 GB once, into $G/lidar, and writes $G/ras/hag2.npy (height above ground at 2 m).
# If the state's server cannot be reached the bake carries on without it.
# Then the state's 2023 3D buildings give most buildings their real roof shapes (cities/new-haven/bake/fetch_roofs.py).
set -e
: "${ROOT:?run this with: npm run bake}"; cd "$ROOT"
V=$ROOT/.geo/venv-world
[ -x "$V/bin/python" ] || { uv venv -q --python 3.12 "$V"; uv pip install -q --python "$V/bin/python" -r tools/bake/requirements.txt; }
mkdir -p "$G/ras" "$G/lidar"
# lidar/v2 marks a fetch by the corrected script; the first version left half of every surface piece empty
[ -s "$G/lidar/v2" ] || { rm -f "$G/ras/hag2.npy"; "$V/bin/python" cities/new-haven/bake/fetch_lidar.py "$G" || echo "lidar: not fetched this time; the bake carries on without it"; }
# the land itself from the same survey: fill_dtm.py takes ras/dtm10.npy as the ground and fills any gaps from the open tiles
if [ -s "$G/ras/hag2.npy" ] && [ "$G/ras/dtm10_2023.npy" -nt "$G/ras/dtm10.npy" ]; then cp "$G/ras/dtm10_2023.npy" "$G/ras/dtm10.npy"; rm -f "$G/ras/dtm10f.npy"; fi
# measured roofs from the state's 2023 3D buildings (two files, 1.1 GB once, into $G/b3d); roofs/v2 marks a finished conversion.
# Without them the bake still runs and every building is its footprint pushed up to the LiDAR height.
if [ ! -s "$G/roofs/v2" ]; then
  "$V/bin/python" -c 'import pyogrio' 2>/dev/null || uv pip install -q --python "$V/bin/python" pyogrio
  "$V/bin/python" cities/new-haven/bake/fetch_roofs.py "$G" || { rm -rf "$G/roofs"; echo "roofs: not built this time; the bake carries on without them"; }
fi
# night-time brightness (about 20 KB kept, read once from a public store) tells the bake which streets are lit, so lamps
# are put where the city really glows. Without it the bake lights town-centre streets by rule, as before.
if [ ! -s "$G/ras/ntl.npy" ]; then
  "$V/bin/python" -c 'import xarray, zarr, obstore' 2>/dev/null || uv pip install -q --python "$V/bin/python" "xarray>=2025.1" "zarr>=3" obstore
  "$V/bin/python" cities/new-haven/bake/fetch_ntl.py "$G" || { rm -f "$G/ras/ntl.npy" "$G/ras/ntl.json"; echo "night lights: not fetched this time; the bake carries on without them"; }
fi
# year built and use of each lot from the state's parcel layer (CC0; 65 MB read once, about 6 minutes, 20 MB kept) steer
# which wall material a building gets. Without it the bake picks materials by height and size alone, as before.
if [ ! -s "$G/misc/parcels.pkl" ]; then
  mkdir -p "$G/misc"
  "$V/bin/python" cities/new-haven/bake/fetch_parcels.py "$G" || { rm -f "$G/misc/parcels.pkl" "$G/misc/parcels.pkl.part"; echo "parcels: not fetched this time; the bake carries on without them"; }
fi
# the state's 2023 photograph from above, at 2 m (about 45 requests, two minutes; 630 MB kept in the cache), gives each
# roof the colour it really has. It needs the LiDAR heights. Without it roofs keep the colours picked by rule.
if [ -s "$G/ras/hag2.npy" ] && [ ! -s "$G/ras/ortho2.npy" ]; then
  "$V/bin/python" cities/new-haven/bake/fetch_ortho.py "$G" || { rm -f "$G/ras/ortho2.npy" "$G/ras/ortho2.npy.part"; echo "ortho: not fetched this time; the bake carries on without it"; }
fi
# the real outline of every road surface from the state's 2023 impervious surface layer (CC0; about 1,400 shapes in 360
# requests, ten minutes once, 40 MB kept): true kerb lines, corners and islands. Without it roads are strips drawn by rule.
if [ ! -s "$G/misc/roadsurf.pkl" ]; then
  mkdir -p "$G/misc"
  "$V/bin/python" cities/new-haven/bake/fetch_roads.py "$G" || { rm -f "$G/misc/roadsurf.pkl" "$G/misc/roadsurf.pkl.part"; echo "road outlines: not fetched this time; the bake carries on without them"; }
fi
# who stops at each junction, from the state DOT's roadway inventory (about 18,000 approaches, under a minute once): the
# simulated cars obey the real signals and stop signs. Without it the bake goes by mapped stop signs and the size of streets.
if [ ! -s "$G/misc/approaches.pkl" ]; then
  mkdir -p "$G/misc"
  "$V/bin/python" cities/new-haven/bake/fetch_junctions.py "$G" || { rm -f "$G/misc/approaches.pkl" "$G/misc/approaches.pkl.part"; echo "junctions: not fetched this time; the bake carries on without them"; }
fi
sh tools/bake/world.sh
# beside the tiles: the city's bike network as switchable layers, and a record for each building (year, use, floor area
# and an estimate of its energy use: cities/new-haven/ENERGY.md). Either may fail without spoiling the bake.
"$V/bin/python" cities/new-haven/bake/overlays.py "$G" "$OUT" || echo "overlays: not built this time"
"$V/bin/python" cities/new-haven/bake/records.py "$G" "$OUT" || echo "records: not built this time"
# the year each building was built, from those records, for the view of the city as it stood in a chosen year
# (the step is the engine's own, kept with Boston's recipe; it reads only the baked tiles and records)
npx tsx cities/boston/bake/years.ts "$OUT" || echo "years: not built this time"
