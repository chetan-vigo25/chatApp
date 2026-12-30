/**
 * Step 36 — the HTML page the location picker's WebView runs: a Leaflet map
 * (vendored, no network for the library) on the tile source from utils/mapTiles.
 *
 * Page → app (window.ReactNativeWebView.postMessage, JSON):
 *   { type: 'ready' }
 *   { type: 'moveend', lat, lng, zoom, byUser }   byUser: the map was dragged/zoomed by a finger
 *   { type: 'movestart', byUser }
 * App → page (injectJavaScript → window.__cmd({...})):
 *   { type: 'view', lat, lng, zoom?, animate? }   move the map (byUser = false)
 *   { type: 'me', lat, lng, accuracy? }           draw the blue "you are here" dot
 *   { type: 'markers', list: [{ id, lat, lng, label, live, mine }] }   Step 38: live-share
 *        markers (letter badges; ended ones grey). Replaces the previous set.
 *   { type: 'fit', padding? }                     fit the view to every marker
 * Page → app also: { type: 'marker', id } when a marker is tapped.
 *
 * The centre pin is drawn by React Native over the WebView, so the chosen
 * point is always the map centre.
 */
import { LEAFLET_JS, LEAFLET_CSS } from '../../vendor/leaflet/leafletAssets';
import { TILE_URL, TILE_ATTRIBUTION, TILE_MAX_ZOOM } from '../../utils/mapTiles';

// Never let a value end the inline <script>.
const safe = (s) => String(s).replace(/<\/(script|style)/gi, '<\\/$1');

export const buildLeafletMapHtml = ({ lat = 20.5937, lng = 78.9629, zoom = 4, dark = false } = {}) => `<!DOCTYPE html>
<html><head>
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<style>${safe(LEAFLET_CSS)}</style>
<style>
  html, body, #map { margin: 0; padding: 0; width: 100%; height: 100%; background: ${dark ? '#1b1f22' : '#e8e8e8'}; }
  .leaflet-control-attribution { font-size: 10px; }
  ${dark ? '.leaflet-tile-pane { filter: brightness(0.75) contrast(1.1) saturate(0.8); }' : ''}
  .lv { width: 34px; height: 34px; border-radius: 50%; border: 3px solid #fff; box-shadow: 0 1px 5px rgba(0,0,0,.45); box-sizing: border-box;
        display: flex; align-items: center; justify-content: center; color: #fff; font: 600 15px/1 -apple-system, Roboto, sans-serif; background: #25D366; }
  .lv.mine { background: #1a73e8; }
  .lv.ended { background: #8696A0; }
  .me-dot { width: 16px; height: 16px; border-radius: 50%; background: #1a73e8; border: 3px solid #fff; box-shadow: 0 0 4px rgba(0,0,0,.4); box-sizing: border-box; }
</style>
</head><body>
<div id="map"></div>
<script>${safe(LEAFLET_JS)}</script>
<script>
(function () {
  var post = function (o) { try { window.ReactNativeWebView.postMessage(JSON.stringify(o)); } catch (e) {} };
  var map = L.map('map', { zoomControl: false, attributionControl: true, worldCopyJump: true })
    .setView([${Number(lat)}, ${Number(lng)}], ${Number(zoom)});
  map.attributionControl.setPrefix(false);
  L.tileLayer(${JSON.stringify(TILE_URL)}, { maxZoom: ${Number(TILE_MAX_ZOOM)}, attribution: ${JSON.stringify(TILE_ATTRIBUTION)} }).addTo(map);
  var programmatic = false, byUser = false, me = null, meRing = null, marks = {};
  var esc = function (t) { return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; }); };
  map.on('movestart', function () { byUser = !programmatic; post({ type: 'movestart', byUser: byUser }); });
  map.on('moveend', function () {
    var c = map.getCenter();
    post({ type: 'moveend', lat: c.lat, lng: c.lng, zoom: map.getZoom(), byUser: byUser });
    programmatic = false; byUser = false;
  });
  window.__cmd = function (m) {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'view' && isFinite(m.lat) && isFinite(m.lng)) {
      programmatic = true;
      map.setView([m.lat, m.lng], isFinite(m.zoom) ? m.zoom : map.getZoom(), { animate: m.animate !== false });
    } else if (m.type === 'me' && isFinite(m.lat) && isFinite(m.lng)) {
      var ll = [m.lat, m.lng];
      if (!me) me = L.marker(ll, { icon: L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [16, 16], iconAnchor: [8, 8] }), interactive: false, keyboard: false }).addTo(map);
      else me.setLatLng(ll);
      if (isFinite(m.accuracy) && m.accuracy > 0) {
        if (!meRing) meRing = L.circle(ll, { radius: m.accuracy, color: '#1a73e8', weight: 1, fillOpacity: 0.12, interactive: false }).addTo(map);
        else meRing.setLatLng(ll).setRadius(m.accuracy);
      }
    } else if (m.type === 'markers' && Array.isArray(m.list)) {
      var keep = {};
      m.list.forEach(function (x) {
        if (!x || !isFinite(x.lat) || !isFinite(x.lng) || x.id == null) return;
        var id = String(x.id); keep[id] = 1;
        var cls = 'lv' + (x.mine ? ' mine' : '') + (x.live ? '' : ' ended');
        var html = '<div class="' + cls + '">' + esc(String(x.label || '?').slice(0, 1).toUpperCase()) + '</div>';
        var icon = L.divIcon({ className: '', html: html, iconSize: [34, 34], iconAnchor: [17, 17] });
        if (marks[id]) { marks[id].setLatLng([x.lat, x.lng]); marks[id].setIcon(icon); }
        else {
          marks[id] = L.marker([x.lat, x.lng], { icon: icon, keyboard: false }).addTo(map);
          marks[id].on('click', function () { post({ type: 'marker', id: id }); });
        }
      });
      Object.keys(marks).forEach(function (id) { if (!keep[id]) { map.removeLayer(marks[id]); delete marks[id]; } });
    } else if (m.type === 'fit') {
      var pts = Object.keys(marks).map(function (id) { return marks[id].getLatLng(); });
      if (!pts.length) return;
      programmatic = true;
      if (pts.length === 1) map.setView(pts[0], Math.max(map.getZoom(), 16), { animate: false });
      else map.fitBounds(L.latLngBounds(pts), { padding: [isFinite(m.padding) ? m.padding : 60, isFinite(m.padding) ? m.padding : 60], maxZoom: 17, animate: false });
    }
  };
  post({ type: 'ready' });
})();
</script>
</body></html>`;

export default buildLeafletMapHtml;
