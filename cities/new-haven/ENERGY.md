# Building energy in Living New Haven: an estimate, and how it is made

The card that opens when you pick a building shows a line labelled **Energy, estimated**. It is not a meter
reading and not a simulation of that building. It is a typical figure for the kind and age of building, multiplied
by the building's floor area. This page records exactly where each number comes from, so the estimate can be
checked, changed or replaced.

The code is `cities/new-haven/bake/records.py`. It runs at the end of `npm run bake` and writes
`web/public/city/r/`.

## What goes into it

| Piece | Source | Licence |
|---|---|---|
| Year built, use class | Connecticut statewide parcel layer, already fetched for the bake (`.geo/new-haven/misc/parcels.pkl`) | CC0 |
| Floor area | Model America v1, Oak Ridge National Laboratory, doi:10.15485/2283980, the Connecticut table (`CT.csv`, 314 MB) | CC BY 4.0 |
| Energy per square foot, homes | US EIA, 2020 Residential Energy Consumption Survey, table CE1.2 (Northeast), by year built | US government, public domain |
| Energy per square foot, other buildings | ENERGY STAR Portfolio Manager, "U.S. Energy Use Intensity by Property Type" (August 2024), national median site EUI | US government, public domain |

A baked building takes the floor area of the nearest Model America building within 12 m. A building with no match
gets year and use only, and no energy line.

## The rule

Site energy use, in thousand Btu per square foot a year, by the parcel's use class:

| Parcel use class | Figure | Where it comes from |
|---|---|---|
| House, one to three families | by year built, below | RECS 2020 CE1.2 |
| Flats | 59.6 | ENERGY STAR: Multifamily Housing |
| Shops and offices | 52.2 | mean of ENERGY STAR Office (52.9) and Retail Store (51.4); the parcel class does not tell them apart |
| Public or institutional | 59.1 | plain average of ENERGY STAR K-12 School (48.5), College/University (84.3), Worship Facility (30.5), Library (71.6), Fire/Police Station (63.5), Social/Meeting Hall (56.1) |
| Industry | none | ENERGY STAR publishes no median for manufacturing, so no estimate is shown |

Homes, by year built (RECS 2020, Northeast):

| Built | kBtu per sq ft |
|---|---|
| before 1950 | 54.6 |
| 1950s | 53.8 |
| 1960s | 51.1 |
| 1970s | 48.5 |
| 1980s | 43.5 |
| 1990s | 42.2 |
| 2000s | 40.3 |
| 2010 to 2015 | 34.5 |
| 2016 to 2020 | 33.7 |
| year unknown | 48.8 (all Northeast homes) |

The card shows the figure per square foot and, from it, "about N million Btu a year" (figure x floor area / 1000).

## What it is not

- **Not metered.** No building's real consumption is in here. Two neighbouring houses of the same decade get the
  same figure per square foot whatever their insulation, heating fuel or occupants.
- **Coarse.** The parcel layer gives five use classes. A hospital, a lab and a church are all "public or
  institutional" and get the same 59.1, though ENERGY STAR's own medians for them differ widely (a hospital is 234.3).
  Yale's laboratories in particular will be well under-stated.
- **National and regional medians**, not New Haven figures. Homes use the Northeast table; everything else is a US median.
- **No carbon figure.** Turning energy into emissions needs the fuel split of each building, which is not known.
- **Floor area is itself modelled.** Model America derives it from footprint and height, and its building types are statistical.
- **Not every building.** About nine in ten baked buildings get an estimate; industry and unmatched buildings do not.

## The heavier route, not taken

Model America also publishes a ready-to-run EnergyPlus model of every building in New Haven County (248,809 input
files; 5.3 GB zipped as IDF, 10.6 GB as OSM). They are inputs, not results: getting energy from them means running
EnergyPlus on each one. The archives were not downloaded. If that is ever done, the output can replace the `e`
field in `records.py` and the "estimated" label can say "simulated" instead.

Real, metered figures would have to come from the owners: Yale publishes campus-wide totals, and Connecticut has no
building benchmarking law that makes per-building data public, as Boston's BERDO does.

## Credit to show

Model America v1 is CC BY 4.0 and must be credited where the data is shown. The records' `meta.json` carries the line
"floor area from Model America v1, Oak Ridge National Laboratory (CC BY 4.0, doi:10.15485/2283980)" and the
estimate's own caveat, and the building card prints both under the figures. It is not yet listed in the app's
"Data sources" drawer, which only lists live feeds.
