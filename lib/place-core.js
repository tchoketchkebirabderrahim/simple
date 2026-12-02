/* Simple Cook: small helpers for the food map (no dependencies). */
(function () {
  "use strict";
  window.SC_PLACE = {
    radiusBounds: function (lat, lng, km) {
      var dLat = km / 111.32, dLng = km / (111.32 * Math.max(0.01, Math.cos((lat * Math.PI) / 180)));
      return { west: lng - dLng, east: lng + dLng, south: Math.max(-90, lat - dLat), north: Math.min(90, lat + dLat) };
    },
    safeHttp: function (u) { try { var x = new URL(u); return x.protocol === "https:" || x.protocol === "http:" ? x.href : null; } catch (e) { return null; } },
    dirUrls: function (lat, lng) {
      var ll = encodeURIComponent(lat + "," + lng);
      return { google: "https://www.google.com/maps/dir/?api=1&destination=" + ll, apple: "https://maps.apple.com/?daddr=" + ll, osm: "https://www.openstreetmap.org/directions?to=" + ll };
    },
    // Opening hours are not collected yet, so we never claim a place is open or closed.
    openNow: function () { return null; },
  };
})();
