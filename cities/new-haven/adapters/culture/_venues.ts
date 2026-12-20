/** Curated venues, adapted from Boston's list (cities/boston/adapters/culture/_venues.ts). Each point is the position of the place of
 *  that name in the OpenStreetMap extract for Connecticut (© OpenStreetMap contributors, ODbL), read on 2026-12-18; a place that could
 *  not be found there by name is left out. Capacities are approximate published figures, given only for the six best known and not re-verified.
 *  "Hazell Center" is taken to be the building that holds Charger Gymnasium; that is from memory, not from the map.
 *  Absent on purpose: Long Wharf Theatre (left its Sargent Drive building in 2022 and has no fixed stage) and the Criterion cinema (closed).
 *  Columns: key, name, kind, capacity (0 = not applicable/unknown), lat, lon, name aliases, street address, town initial. */
type Row = [string, string, string, number, number, number, string, string, string];
const ROWS: Row[] = [
  ['yale-bowl', 'Yale Bowl', 'stadium', 61446, 41.31323, -72.96049, 'yale bowl', '', 'N'],
  ['reese-stadium', 'Reese Stadium', 'stadium', 0, 41.31168, -72.96215, 'reese stadium', '', 'N'],
  ['yale-field', 'Yale Field', 'stadium', 0, 41.30928, -72.95926, 'yale field|bush field|bush \'48 field', '', 'W'],
  ['westville-music-bowl', 'Westville Music Bowl', 'amphitheater', 0, 41.31184, -72.95740, 'westville music bowl|connecticut tennis center', '', 'N'],
  ['ingalls-rink', 'Ingalls Rink', 'arena', 3500, 41.31680, -72.92501, 'ingalls rink|ingalls ice rink', '73 sachem st', 'N'],
  ['payne-whitney', 'Payne Whitney Gymnasium', 'arena', 0, 41.31372, -72.93102, 'payne whitney|lee amphitheater|brady squash center|kiphuth exhibition pool', '70 tower parkway', 'N'],
  ['dewitt-stadium', 'DeWitt Family Stadium', 'stadium', 0, 41.31269, -72.96854, 'dewitt family stadium|dewitt family field', '', 'N'],
  ['cullman-heyman', 'Cullman-Heyman Tennis Center', 'arena', 0, 41.31024, -72.96206, 'cullman-heyman tennis center', '', 'N'],
  ['coxe-cage', 'Coxe Cage', 'arena', 0, 41.31104, -72.96196, 'coxe cage', '', 'N'],
  ['pelz-gym', 'Pelz Gymnasium', 'arena', 0, 41.33506, -72.94395, 'pelz gymnasium|pelz gym', '', 'N'],
  ['bowen-field', 'Bowen Field', 'stadium', 0, 41.32608, -72.93991, 'bowen field', '', 'N'],
  ['jess-dow-field', 'Jess Dow Field', 'stadium', 0, 41.33655, -72.94997, 'jess dow field', '', 'N'],
  ['moore-field-house', 'Moore Field House', 'arena', 0, 41.33544, -72.95142, 'moore field house', '125 wintergreen ave', 'N'],
  ['dellacamera-stadium', 'DellaCamera Stadium', 'stadium', 0, 41.29585, -72.96731, 'dellacamera stadium', '', 'W'],
  ['charger-gym', 'Charger Gymnasium', 'arena', 0, 41.29676, -72.96344, 'charger gymnasium|charger gym|hazell center', '', 'W'],
  ['mt-bank-arena', 'M&T Bank Arena', 'arena', 0, 41.41386, -72.91119, 'm&t bank arena|people\'s united center|td bank sports center', '', 'H'],
  ['woolsey-hall', 'Woolsey Hall', 'concert hall', 2650, 41.31126, -72.92614, 'woolsey hall', '', 'N'],
  ['sprague-hall', 'Sprague Memorial Hall', 'concert hall', 0, 41.31074, -72.92660, 'sprague memorial hall|sprague hall|morse recital hall', '470 college st', 'N'],
  ['shubert', 'Shubert Theatre', 'theater', 1600, 41.30635, -72.92885, 'shubert theatre|shubert theater|shubert performing arts center', '', 'N'],
  ['college-street-music-hall', 'College Street Music Hall', 'music hall', 2000, 41.30666, -72.92931, 'college street music hall', '', 'N'],
  ['toads-place', 'Toad\'s Place', 'music club', 1000, 41.31151, -72.92963, 'toad\'s place', '300 york st', 'N'],
  ['cafe-nine', 'Cafe Nine', 'music club', 0, 41.30366, -72.92393, 'cafe nine', '', 'N'],
  ['firehouse-12', 'Firehouse 12', 'music club', 0, 41.30402, -72.92467, 'firehouse 12', '', 'N'],
  ['space-ballroom', 'Space Ballroom', 'music club', 0, 41.35391, -72.92533, 'space ballroom', '295 treadwell st', 'H'],
  ['yale-rep', 'Yale Repertory Theatre', 'theater', 0, 41.30812, -72.93158, 'yale repertory theatre|yale repertory theater|yale rep', '1120 chapel st', 'N'],
  ['university-theatre', 'University Theatre', 'theater', 0, 41.30973, -72.93118, 'university theatre|university theater', '', 'N'],
  ['iseman-theater', 'Iseman Theater', 'theater', 0, 41.30856, -72.93290, 'iseman theater|iseman theatre', '', 'N'],
  ['yale-cabaret', 'Yale Cabaret', 'theater', 0, 41.30957, -72.93271, 'yale cabaret', '', 'N'],
  ['off-broadway', 'Off Broadway Theater', 'theater', 0, 41.31177, -72.93019, 'off broadway theater|off broadway theatre', '41 broadway', 'N'],
  ['lyman-center', 'Lyman Center for the Performing Arts', 'theater', 0, 41.33160, -72.94684, 'lyman center', '', 'N'],
  ['cinemark-north-haven', 'Cinemark North Haven', 'cinema', 0, 41.35898, -72.87459, 'cinemark north haven', '550 universal dr', 'O'],
  ['yale-art-gallery', 'Yale University Art Gallery', 'museum', 0, 41.30843, -72.93067, 'yale university art gallery|yale art gallery', '1111 chapel st', 'N'],
  ['british-art', 'Yale Center for British Art', 'museum', 0, 41.30790, -72.93086, 'yale center for british art|center for british art', '1080 chapel st', 'N'],
  ['peabody', 'Yale Peabody Museum', 'museum', 0, 41.31600, -72.92126, 'peabody museum|yale peabody', '170 whitney ave', 'N'],
  ['new-haven-museum', 'New Haven Museum', 'museum', 0, 41.31402, -72.92206, 'new haven museum', '114 whitney ave', 'N'],
  ['mcgivney-center', 'Blessed Michael McGivney Pilgrimage Center', 'museum', 0, 41.30210, -72.92401, 'mcgivney pilgrimage center|knights of columbus museum', '1 state st', 'N'],
  ['childrens-museum', 'Connecticut Children\'s Museum', 'museum', 0, 41.30852, -72.92153, 'connecticut children\'s museum', '22 wall st', 'N'],
  ['eli-whitney-museum', 'Eli Whitney Museum', 'museum', 0, 41.33578, -72.91064, 'eli whitney museum', '915 whitney ave', 'H'],
  ['trolley-museum', 'The Shore Line Trolley Museum', 'museum', 0, 41.27434, -72.86278, 'shore line trolley museum|trolley museum', '17 river st', 'E'],
  ['beinecke', 'Beinecke Rare Book & Manuscript Library', 'library', 0, 41.31160, -72.92732, 'beinecke', '121 wall st', 'N'],
  ['medical-library', 'Harvey Cushing/John Hay Whitney Medical Library', 'library', 0, 41.30300, -72.93324, 'harvey cushing/john hay whitney medical library|cushing/whitney medical library|medical historical library', '333 cedar st', 'N'],
  ['ives-library', 'New Haven Free Public Library, Ives Main Library', 'library', 0, 41.30907, -72.92476, 'ives main library|ives memorial library|ives squared', '133 elm st', 'N'],
  ['q-house', 'Dixwell Community House (Q House)', 'civic', 0, 41.31831, -72.93310, 'q house|dixwell community house', '197 dixwell ave', 'N'],
  ['city-hall', 'New Haven City Hall', 'civic', 0, 41.30737, -72.92428, 'new haven city hall', '165 church st', 'N'],
  ['canal-dock', 'Canal Dock Boathouse', 'hall', 0, 41.29601, -72.91569, 'canal dock boathouse', '', 'N'],
  ['schwarzman-center', 'Yale Schwarzman Center', 'hall', 0, 41.31181, -72.92637, 'schwarzman center', '', 'N'],
  ['battell-chapel', 'Battell Chapel', 'hall', 0, 41.30942, -72.92757, 'battell chapel', '', 'N'],
  ['omni', 'Omni New Haven Hotel', 'hotel', 0, 41.30568, -72.92732, 'omni new haven', '155 temple st', 'N'],
  ['whitney-humanities', 'Whitney Humanities Center', 'lecture hall', 0, 41.30985, -72.92354, 'whitney humanities center', '53 wall st', 'N'],
  ['humanities-quad', 'Humanities Quadrangle', 'lecture hall', 0, 41.31231, -72.92936, 'humanities quadrangle', '320 york st', 'N'],
  ['luce-hall', 'Luce Hall', 'lecture hall', 0, 41.31442, -72.92433, 'luce hall', '34 hillhouse ave', 'N'],
  ['kroon-hall', 'Kroon Hall', 'lecture hall', 0, 41.31679, -72.92335, 'kroon hall', '195 prospect st', 'N'],
  ['evans-hall', 'Evans Hall, Yale School of Management', 'lecture hall', 0, 41.31516, -72.92016, 'evans hall|yale school of management', '165 whitney ave', 'N'],
  ['law-school', 'Yale Law School', 'lecture hall', 0, 41.31204, -72.92814, 'yale law school|sterling law building', '127 wall st', 'N'],
  ['rudolph-hall', 'Rudolph Hall', 'lecture hall', 0, 41.30877, -72.93185, 'rudolph hall|yale school of architecture', '180 york st', 'N'],
  ['linsly-chittenden', 'Linsly-Chittenden Hall', 'lecture hall', 0, 41.30860, -72.92950, 'linsly-chittenden', '63 high st', 'N'],
  ['greenberg-center', 'Greenberg Conference Center', 'lecture hall', 0, 41.32227, -72.92190, 'greenberg conference center', '391 prospect st', 'N'],
  ['divinity-school', 'Yale Divinity School', 'lecture hall', 0, 41.32343, -72.92178, 'yale divinity school|marquand chapel', '', 'N'],
  ['neighborhood-music-school', 'Neighborhood Music School', 'arts center', 0, 41.31142, -72.92164, 'neighborhood music school', '', 'N'],
  ['creative-arts-workshop', 'Creative Arts Workshop', 'arts center', 0, 41.31119, -72.92129, 'creative arts workshop', '80 audubon st', 'N'],
  ['marsh-garden', 'Marsh Botanical Garden', 'garden', 0, 41.32173, -72.92463, 'marsh botanical garden|marsh botanical gardens', '', 'N'],
  ['new-haven-green', 'New Haven Green', 'park', 0, 41.30775, -72.92643, 'new haven green', '', 'N'],
  ['wooster-square', 'Wooster Square Park', 'park', 0, 41.30476, -72.91777, 'wooster square', '', 'N'],
  ['east-rock-park', 'East Rock Park', 'park', 0, 41.32981, -72.90454, 'east rock park', '', 'N'],
  ['edgerton-park', 'Edgerton Park', 'park', 0, 41.33403, -72.91421, 'edgerton park', '', 'N'],
  ['edgewood-park', 'Edgewood Park', 'park', 0, 41.31938, -72.95553, 'edgewood park', '', 'N'],
  ['lighthouse-point', 'Lighthouse Point Park', 'park', 0, 41.25040, -72.90040, 'lighthouse point', '', 'N'],
  ['savin-rock', 'Savin Rock Park', 'park', 0, 41.25486, -72.95616, 'savin rock park', '', 'W'],
  ['town-center-park', 'Hamden Town Center Park', 'park', 0, 41.38088, -72.90920, 'town center park', '', 'H'],
  ['cross-campus', 'Cross Campus', 'campus', 0, 41.31047, -72.92727, 'cross campus', '', 'N'],
  ['old-campus', 'Old Campus', 'campus', 0, 41.30875, -72.92853, 'old campus', '', 'N'],
];
const TOWN: Record<string, string> = { N: 'new haven', W: 'west haven', H: 'hamden', E: 'east haven', O: 'north haven' };
const ABBR: [RegExp, string][] = [[/\bstreet\b/g, 'st'], [/\bavenue\b/g, 'ave'], [/\bav\b/g, 'ave'], [/\bdrive\b/g, 'dr'], [/\broad\b/g, 'rd'], [/\bboulevard\b/g, 'blvd'], [/\bplace\b/g, 'pl'], [/\bhighway\b/g, 'hwy'], [/\bsquare\b/g, 'sq'], [/\bpkwy\b/g, 'parkway']];
const norm = (s: string) => ABBR.reduce((x, [a, b]) => x.replace(a, b), s.toLowerCase().replace(/<[^>]+>/g, ' ').replace(/&amp;|&/g, ' and ').replace(/&#?\w+;|['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim());

export interface Venue { key: string; name: string; kind: string; capacity?: number; lat: number; lon: number; aliases: string[]; address: string; city: string }
export const VENUES: Venue[] = ROWS.map(([key, name, kind, cap, lat, lon, a, address, c]) => ({
  key, name, kind, capacity: cap || undefined, lat, lon, aliases: a.split('|').filter(Boolean).map(norm), address: norm(address), city: TOWN[c] ?? 'new haven',
}));
export const venue = (key: string) => VENUES.find((v) => v.key === key);

/** Areas lose to buildings when both are mentioned ("Woolsey Hall, by Cross Campus"). */
const AREA = new Set(['plaza', 'park', 'campus']);
const TOWNS = Object.values(TOWN);

/** Match free text (a location line, not a description) to a known venue. No match → undefined; never guesses. */
export function matchVenue(text: string | undefined | null, city?: string): Venue | undefined {
  if (!text) return undefined;
  // "north haven" and "west haven" must not also count as "new haven", which they do not contain; the longest names are tried as written
  const t = ` ${norm(String(text))} `, named = city ? [norm(city)] : TOWNS.filter((c) => t.includes(` ${c} `));
  let best: Venue | undefined, score = 0;
  for (const v of VENUES) {
    for (const a of v.aliases) if (t.includes(` ${a} `)) { const s = a.length + (AREA.has(v.kind) ? 0 : 100); if (s > score) { score = s; best = v; } }
    // street addresses repeat between towns, so the town has to agree
    if (v.address && t.includes(` ${v.address} `) && named.includes(v.city)) { const s = v.address.length + (AREA.has(v.kind) ? 0 : 60); if (s > score) { score = s; best = v; } }
  }
  return best;
}
