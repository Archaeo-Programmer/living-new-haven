"""OSM PBF -> the point marks a street carries, in local metres: marked pedestrian crossings, traffic signals, stop signs.
Kept apart from layers.pkl so that a city baked before this step existed gains them without its extract being redone."""
import sys, pickle, osmium
sys.path.insert(0, __file__.rsplit('/', 1)[0])
from geo import *
pbf, out = sys.argv[1], sys.argv[2]
PAD = 0.015
M = {'crossing': [], 'signal': [], 'stop': []}
for o in osmium.FileProcessor(pbf, osmium.osm.NODE).with_filter(osmium.filter.KeyFilter('highway')):
    lon, lat = o.location.lon, o.location.lat
    if not (W - PAD < lon < E + PAD and S - PAD < lat < N + PAD): continue
    t = o.tags; h = t.get('highway'); x, y = fwd(lon, lat); x, y = float(x), float(y)
    if h == 'crossing':
        # only a crossing somebody recorded as painted: an untagged one may be a bare kerb ramp
        c, m = t.get('crossing', ''), t.get('crossing:markings', '')
        no = m == 'no' or c == 'unmarked' or c == 'no'
        yes = m not in ('', 'no') or any(v in c for v in ('marked', 'zebra', 'uncontrolled', 'traffic_signals')) and 'unmarked' not in c
        if yes and not no: M['crossing'].append((x, y, m or c))
    elif h == 'traffic_signals': M['signal'].append((x, y))
    elif h == 'stop': M['stop'].append((x, y, t.get('direction', '')))
pickle.dump(M, open(out, 'wb'), protocol=5)
print('street marks:', {k: len(v) for k, v in M.items()})
