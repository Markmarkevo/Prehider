import { Map, Marker, setWorkerUrl } from './vendor/maplibre/maplibre-gl.mjs';

const TILE_ORIGIN = 'https://tiles.openfreemap.org';
const MAX_MAP_LATITUDE = 85.051129;
const ORDERED_OPS = new Set(['<', '<=', '>', '>=']);
const EMPTY_ICON = { width: 1, height: 1, data: new Uint8Array(4) };

setWorkerUrl(new URL('./vendor/maplibre/maplibre-gl-worker.mjs', import.meta.url).href);

function mapCenter(longitude, latitude) {
  return [longitude, Math.max(-MAX_MAP_LATITUDE, Math.min(MAX_MAP_LATITUDE, latitude))];
}

function isGetExpression(value) {
  return Array.isArray(value) && value[0] === 'get' && value.length >= 2;
}

function nullableGet(value) {
  if (isGetExpression(value)) return value;
  if (Array.isArray(value) && value.length === 2 && (value[0] === 'number' || value[0] === 'string') && isGetExpression(value[1])) {
    return value[1];
  }
  return null;
}

function comparisonType(value) {
  if (typeof value === 'number' || (Array.isArray(value) && value[0] === 'zoom')) return 'number';
  if (typeof value === 'string') return 'string';
  return null;
}

// Guard ordered comparisons on nullable tile properties so MapLibre returns false
// without emitting console warnings (which Chrome logs under extension Errors).
function guardFilter(expression) {
  if (!Array.isArray(expression) || !expression.length) return expression;
  const op = expression[0];
  if (op === 'literal' || op === 'get' || op === 'has') return expression;
  if (op === 'match') {
    return expression.map((item, i) => (i >= 2 && i < expression.length - 1 && i % 2 === 0 ? item : guardFilter(item)));
  }
  const next = [op, ...expression.slice(1).map(guardFilter)];
  if (!ORDERED_OPS.has(op) || (next.length !== 3 && next.length !== 4)) return next;
  const [, left, right] = next;
  const leftGet = nullableGet(left);
  const rightGet = nullableGet(right);
  const rightType = comparisonType(right);
  const leftType = comparisonType(left);
  const checks = [];
  if (leftGet && rightType) {
    checks.push(['==', ['typeof', leftGet], rightType]);
  } else if (rightGet && leftType) {
    checks.push(['==', ['typeof', rightGet], leftType]);
  } else if (leftGet && rightGet) {
    checks.push(
      ['==', ['typeof', leftGet], ['typeof', rightGet]],
      ['any', ['==', ['typeof', leftGet], 'number'], ['==', ['typeof', leftGet], 'string']]
    );
  }
  return checks.length ? ['all', ...checks, next] : next;
}

export function sanitizeStyle(style) {
  if (!style || !Array.isArray(style.layers)) return style;
  return {
    ...style,
    layers: style.layers.map((layer) => (layer?.filter ? { ...layer, filter: guardFilter(layer.filter) } : layer))
  };
}

export function makeOnlineMap(layer, view, initialPoint, onPick, onReady, onError) {
  const container = layer.querySelector('.location-map-surface');
  const center = mapCenter(view.longitude, view.latitude);
  const centeredOnPoint = initialPoint?.longitude === view.longitude && initialPoint?.latitude === view.latitude;
  const zoom = Math.log2(view.width * view.zoom / 512);
  const map = new Map({
    container,
    style: TILE_ORIGIN + '/styles/liberty',
    center,
    zoom: Math.max(zoom, centeredOnPoint ? 10 : 0),
    maxZoom: 20,
    maxPitch: 0,
    dragRotate: false,
    scrollZoom: false,
    attributionControl: false,
    transformStyle: (_previous, next) => sanitizeStyle(next),
    transformRequest(url) {
      if (new URL(url).origin !== TILE_ORIGIN) throw Error('Unexpected online map resource');
      return { url, credentials: 'omit', referrerPolicy: 'no-referrer' };
    }
  });
  map.setMissingStyleImageResolver((id) => {
    if (id && map.style && !map.hasImage(id)) map.addImage(id, EMPTY_ICON);
  });
  map.once('idle', onReady);
  map.on('error', () => queueMicrotask(onError));
  map.on('webglcontextlost', onError);

  const zoomIn = layer.querySelector('[data-map-zoom="in"]');
  const zoomOut = layer.querySelector('[data-map-zoom="out"]');
  const reset = layer.querySelector('[data-map-reset]');
  function updateZoomButtons() {
    zoomIn.disabled = map.getZoom() >= map.getMaxZoom();
    zoomOut.disabled = map.getZoom() <= map.getMinZoom();
  }
  function zoomMap(step) {
    map.zoomTo(map.getZoom() + step, { duration: 0 });
  }
  function resetMap() {
    map.jumpTo({ center: [0, 0], zoom: 0 });
  }
  // Abort these listeners when unloading the online map. The buttons are shared by later instances.
  const controls = new AbortController();
  zoomIn.addEventListener('click', () => zoomMap(1), { signal: controls.signal });
  zoomOut.addEventListener('click', () => zoomMap(-1), { signal: controls.signal });
  reset.addEventListener('click', resetMap, { signal: controls.signal });
  map.on('zoom', updateZoomButtons);
  updateZoomButtons();

  function pick(location) {
    const { lng, lat } = location.wrap();
    onPick(lat.toFixed(6), lng.toFixed(6));
  }
  map.on('click', (event) => pick(event.lngLat));
  const canvas = map.getCanvas();
  canvas.dataset.i18nAria = 'location_map_title';
  canvas.setAttribute('aria-label', layer.closest('.location-map').querySelector('[data-map-offline] canvas').getAttribute('aria-label'));
  canvas.setAttribute('aria-describedby', 'location-map-help');
  canvas.addEventListener('focus', () => map.scrollZoom.enable());
  canvas.addEventListener('blur', () => map.scrollZoom.disable());
  canvas.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') pick(map.getCenter());
    else if (event.key === 'Home') resetMap();
    else return;
    event.preventDefault();
  });

  const pin = document.createElement('span');
  pin.className = 'location-map-pin';
  pin.setAttribute('aria-hidden', 'true');
  const marker = new Marker({ element: pin });
  let point = null;
  function setPoint(next, recenter) {
    if (point?.latitude === next?.latitude && point?.longitude === next?.longitude) return;
    point = next;
    if (!point) {
      marker.remove();
      return;
    }
    const coordinates = mapCenter(point.longitude, point.latitude);
    marker.setLngLat(coordinates).addTo(map);
    if (recenter) map.jumpTo({ center: coordinates, zoom: Math.max(12, map.getZoom()) });
  }
  setPoint(initialPoint, false);

  return {
    setPoint,
    getView() {
      const { lng: longitude, lat: latitude } = map.getCenter().wrap();
      return { longitude, latitude, zoom: 512 * 2 ** map.getZoom() / container.clientWidth };
    },
    remove() {
      controls.abort();
      marker.remove();
      map.remove();
    }
  };
}
