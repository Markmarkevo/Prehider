// Isolated-world content script: reads settings from chrome.storage and hands them to
// the MAIN-world script (inject.js) through DOM events. Settings are kept live, so changes
// made in the popup take effect on already-open pages without a reload (for future API calls).
(function () {
  'use strict';
  const EVT_CFG = '__ph_cfg__';
  const EVT_REQ = '__ph_req__';
  const NOISE_TTL_MS = 15 * 60 * 1000;
  let last = null;
  let geoConfig = null;
  let noiseCache = null;

  function replyGeo(payload) {
    document.dispatchEvent(new CustomEvent('__ph_geo_value__', { detail: JSON.stringify(payload) }));
  }

  function policyAllowsGeo() {
    const policy = document.permissionsPolicy || document.featurePolicy;
    return !policy || policy.allowsFeature('geolocation');
  }

  function getNoisyPosition(lat, lng, realAccuracy, radius) {
    const now = Date.now();
    if (noiseCache && noiseCache.radius === radius && now < noiseCache.expiresAt &&
        PH.distanceMeters(noiseCache.realLat, noiseCache.realLng, lat, lng) <= radius / 2) {
      return noiseCache.noisy;
    }
    const base = PH.addLocationNoise(lat, lng, radius);
    const noisy = {
      latitude: base.latitude,
      longitude: base.longitude,
      accuracy: Math.max(Number.isFinite(realAccuracy) ? realAccuracy : 0, base.accuracy)
    };
    noiseCache = { realLat: lat, realLng: lng, noisy, radius, expiresAt: now + NOISE_TTL_MS };
    return noisy;
  }

  // Keep coordinates out of the general settings event. Only a document with a
  // browser grant may receive them, including when scripts request them directly.
  document.addEventListener('__ph_geo_req__', async (event) => {
    let req;
    try {
      req = typeof event.detail === 'string' ? JSON.parse(event.detail) : { id: event.detail, kind: 'query' };
    } catch (e) {
      return;
    }
    const id = req && req.id;
    if (!Number.isSafeInteger(id)) return;
    if (!geoConfig) {
      replyGeo({ id, state: 'disabled', mode: 'fixed', position: null });
      return;
    }
    const mode = geoConfig.mode;
    if (!isSecureContext || !policyAllowsGeo()) {
      replyGeo({ id, state: 'denied', mode, position: null });
      return;
    }

    let permission = null;
    let state = 'prompt';
    try {
      permission = await navigator.permissions.query({ name: 'geolocation' });
      state = permission.state;
    } catch (e) {
      state = 'prompt';
    }

    if (req.kind === 'wait_grant') {
      if (!permission || state !== 'prompt') {
        const position = state === 'granted' && policyAllowsGeo() && geoConfig && geoConfig.mode === 'fixed'
          ? geoConfig.position : null;
        replyGeo({ id, state, mode: geoConfig ? geoConfig.mode : mode, position });
        return;
      }
      let settled = false;
      const done = (nextState) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        permission.removeEventListener('change', onChange);
        const cur = geoConfig;
        const position = nextState === 'granted' && policyAllowsGeo() && cur && cur.mode === 'fixed'
          ? cur.position : null;
        replyGeo({ id, state: nextState, mode: cur ? cur.mode : mode, position });
      };
      const onChange = () => {
        if (permission.state !== 'prompt') done(permission.state);
      };
      const timer = setTimeout(() => done(permission.state), 60000);
      permission.addEventListener('change', onChange);
      if (permission.state !== 'prompt') done(permission.state);
      return;
    }

    if (req.kind === 'noise' && mode === 'noise') {
      const lat = Number(req.latitude);
      const lng = Number(req.longitude);
      const acc = Number(req.accuracy);
      const validCoords = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
      const position = (state === 'granted' || req.fromNative) && policyAllowsGeo() && validCoords
        ? getNoisyPosition(lat, lng, acc, geoConfig.noiseRadius) : null;
      replyGeo({ id, state, mode, position });
      return;
    }

    const position = state === 'granted' && policyAllowsGeo() && mode === 'fixed' ? geoConfig.position : null;
    replyGeo({ id, state, mode, position });
  });

  function isExcluded(hosts) {
    if (!hosts.length) return false;
    if (PH.isExcludedHost(location.hostname, hosts)) return true;
    // Chrome exposes each ancestor's origin, including cross-origin parents.
    const origins = location.ancestorOrigins;
    for (let i = 0; origins && i < origins.length; i++) {
      if (origins[i] !== 'null' && PH.isExcludedHost(new URL(origins[i]).hostname, hosts)) return true;
    }
    return false;
  }

  function send() {
    if (last) document.dispatchEvent(new CustomEvent(EVT_CFG, { detail: last }));
  }

  function push(saved) {
    const s = PH.merge(saved);
    geoConfig = null;
    if (!s.enabled || isExcluded(PH.effectiveExcludedHosts(s))) {
      noiseCache = null;
      last = JSON.stringify({ enabled: false });
      send();
      return;
    }
    const out = Object.assign({}, s);
    if (s.geolocation.enabled) {
      if (s.geolocation.mode === 'noise') {
        geoConfig = { mode: 'noise', noiseRadius: s.geolocation.noiseRadius };
      } else {
        const pos = PH.fixedPosition(s.geolocation);
        if (pos) geoConfig = { mode: 'fixed', position: pos };
      }
    }
    if (!geoConfig || geoConfig.mode !== 'noise' || (noiseCache && noiseCache.radius !== geoConfig.noiseRadius)) {
      noiseCache = null;
    }
    out.geolocation = { enabled: !!geoConfig, mode: geoConfig ? geoConfig.mode : 'fixed' };
    delete out.excludedHosts;
    delete out.gmailCompatibility;
    // The page world cannot load defaults.js, so hand it the brand list for navigator.userAgentData.
    let realBrands = null;
    try {
      realBrands = navigator.userAgentData ? navigator.userAgentData.brands : null;
    } catch (e) { /* ignore */ }
    out.ua = Object.assign({}, s.ua, { brands: PH.uaBrands(s.ua.userAgent, realBrands) });
    last = JSON.stringify(out);
    send();
  }

  document.addEventListener(EVT_REQ, send);

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.settings) push(changes.settings.newValue);
    });
    chrome.storage.local.get('settings').then((r) => {
      if (last === null) push(r.settings);
    }, () => {
      if (last === null) push({ enabled: false });
    });
  } catch (e) {
    // Extension context invalidated (e.g. extension reloaded); nothing to do.
  }
})();
