/**
 * Step 36 — the ONE place the map tile source is set (picker map + bubble).
 *
 * Today: the public OpenStreetMap tile server. Its usage policy does not allow
 * heavy use by apps; before a wide release switch to a keyed provider
 * (MapTiler / Stadia / Carto …) by changing TILE_URL + TILE_ATTRIBUTION here.
 * The attribution must stay visible on the map (OSM licence).
 */
export const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
export const TILE_ATTRIBUTION = '© OpenStreetMap contributors';
export const TILE_MAX_ZOOM = 19;

/** One tile URL (the bubble draws its own 3x3 grid). */
export const tileUrl = (z, x, y) => TILE_URL.replace('{z}', z).replace('{x}', x).replace('{y}', y);

export default { TILE_URL, TILE_ATTRIBUTION, TILE_MAX_ZOOM, tileUrl };
