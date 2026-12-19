#!/bin/sh
# New Haven's recipe: the worldwide bake, with Connecticut's 2023 statewide LiDAR fetched first.
# Run through `npm run bake` (tools/bake.sh), which sets CITY, ROOT, G (downloads) and OUT (tiles).
# The LiDAR step downloads about 1.5 GB once, into $G/lidar, and writes $G/ras/hag2.npy (height above ground at 2 m).
# If the state's server cannot be reached the bake carries on without it.
# Then the state's 2023 3D buildings give most buildings east of about 73.0 W their real roof shapes (cities/new-haven/bake/fetch_roofs.py).
set -e
: "${ROOT:?run this with: npm run bake}"; cd "$ROOT"
V=$ROOT/.geo/venv-world
[ -x "$V/bin/python" ] || { uv venv -q --python 3.12 "$V"; uv pip install -q --python "$V/bin/python" -r tools/bake/requirements.txt; }
mkdir -p "$G/ras" "$G/lidar"
# lidar/v2 marks a fetch by the corrected script; the first version left half of every surface piece empty
[ -s "$G/lidar/v2" ] || { rm -f "$G/ras/hag2.npy"; "$V/bin/python" cities/new-haven/bake/fetch_lidar.py "$G" || echo "lidar: not fetched this time; the bake carries on without it"; }
# the land itself from the same survey: fill_dtm.py takes ras/dtm10.npy as the ground and fills any gaps from the open tiles
if [ -s "$G/ras/hag2.npy" ] && [ "$G/ras/dtm10_2023.npy" -nt "$G/ras/dtm10.npy" ]; then cp "$G/ras/dtm10_2023.npy" "$G/ras/dtm10.npy"; rm -f "$G/ras/dtm10f.npy"; fi
# measured roofs from the state's 2023 3D buildings (582 MB once, into $G/b3d); roofs/v1 marks a finished conversion.
# Without them the bake still runs and every building is its footprint pushed up to the LiDAR height.
if [ ! -s "$G/roofs/v1" ]; then
  "$V/bin/python" -c 'import pyogrio' 2>/dev/null || uv pip install -q --python "$V/bin/python" pyogrio
  "$V/bin/python" cities/new-haven/bake/fetch_roofs.py "$G" || { rm -rf "$G/roofs"; echo "roofs: not built this time; the bake carries on without them"; }
fi
exec sh tools/bake/world.sh
