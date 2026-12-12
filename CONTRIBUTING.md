# Contributing

Living Boston is two things in one repository: an engine that names no place, and Boston, the city it was built for. Other
cities live in their makers' forks and are listed on [Living World](https://world.pja.fyi).

## Where things go

| You have | It goes |
|---|---|
| A new city | Your own fork, in `cities/<id>/`. Start with [docs/NEW_CITY.md](docs/NEW_CITY.md), then add it to [Living World](https://github.com/RealMithrandir/living-world#add-a-city). |
| A fix or a feature every city can use | A pull request here. |
| A feed that works anywhere, taking its place from `city.json` | A pull request here, in `server/src/adapters/`, with its record in `registry/`. See [docs/ADAPTERS.md](docs/ADAPTERS.md). |
| A setting that lets a city do without an engine edit | A pull request here. This is the most useful kind: it saves every later city the same edit. |
| A fix to Boston's data, or a Boston source | A pull request here, in `cities/boston/`. |
| A question, or progress to show | [Discussions](https://github.com/RealMithrandir/living-boston/discussions). |
| A bug, or something you had to edit in the engine to make your city work | [An issue](https://github.com/RealMithrandir/living-boston/issues/new/choose). |

This repository keeps Boston and one small example, Seattle. Other city folders are not merged here, so each city stays with
the person who runs it.

## A pull request

- **One change.** Branch from an up to date `main`, and leave your city's own files out. If the change comes from your fork,
  `git cherry-pick` it onto a branch made from `upstream/main`.
- **No place named in the engine.** `server/src`, `shared` and `web/src` read the city from `city.json`. A new setting is optional,
  is checked in `shared/city.ts`, is described in `docs/NEW_CITY.md`, and leaves a city that does not set it as it was.
- **Say what it does to Boston.** Nothing, ideally. If something changes there, say what.
- **Checks pass.** `npm test`, `npm run typecheck` and `npm run build`, once as they are and once with `CITY=seattle`. The same
  checks run on the pull request. On your first one they wait for a maintainer to start them.
- **A picture** if it changes what is drawn. `tools/dev/shot.mjs` takes one.
- **Feeds follow the rules** in [docs/ADAPTERS.md](docs/ADAPTERS.md): nothing invented, the terms read and recorded, nothing about
  a named person, no keys or contact details in the code.

For anything large, open an issue or a discussion first, so the work is not wasted if it does not fit.

Code you send is under the [MIT license](LICENSE), like the rest. Data keeps its own terms.
