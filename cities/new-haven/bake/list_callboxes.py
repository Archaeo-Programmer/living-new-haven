"""Emergency call boxes (the blue-light phones on and around Yale's campus) from the OpenStreetMap extract the bake uses.

Writes cities/new-haven/adapters/civic/_callboxes.ts, a plain list the `emergency-phones` feed shows. Run it by hand
after a new extract if the list should be refreshed; the bake does not need it.

usage: CITY=new-haven python list_callboxes.py <geo folder>
"""
import os, sys, osmium
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', 'tools', 'bake'))
from geo import *

class Phones(osmium.SimpleHandler):
    def __init__(s): super().__init__(); s.out = []
    def node(s, n):
        if n.tags.get('emergency') != 'phone' or not n.location.valid(): return
        la, lo = n.location.lat, n.location.lon
        if S <= la <= N and W <= lo <= E: s.out.append((round(la, 6), round(lo, 6), (n.tags.get('operator') or '').replace("'", '’').strip()))

h = Phones(); h.apply_file(sys.argv[1] + '/osm/region.osm.pbf'); h.out.sort()
ops = sorted({o for _, _, o in h.out if o})
rows = ',\n'.join(f"  [{la}, {lo}, {ops.index(o) if o else -1}]" for la, lo, o in h.out)
src = f"""// Written by cities/new-haven/bake/list_callboxes.py from the OpenStreetMap extract: do not edit by hand.
// © OpenStreetMap contributors (ODbL). Each row: latitude, longitude, operator (an index into OPERATORS, -1 where not mapped).
export const OPERATORS = {ops!r};
export const CALLBOXES: [number, number, number][] = [
{rows},
];
"""
out = os.path.join(CITY_DIR, 'adapters', 'civic', '_callboxes.ts'); open(out, 'w', encoding='utf8').write(src)
print(f'{len(h.out)} call boxes written to {out}')
