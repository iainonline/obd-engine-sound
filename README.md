# OBD Engine Sound

Reads RPM, throttle, load, speed and coolant temp from a Bluetooth LE ELM327 reader (tested design: vLinker FD+) and synthesizes a live engine sound with Web Audio. Phone audio goes to the car over its normal Bluetooth connection.

Needs Chrome on Android and HTTPS (Web Bluetooth). Host this folder anywhere static
(GitHub Pages, Netlify Drop, Cloudflare Pages), open the URL in Chrome, then menu > Install app.

Local test: `python3 -m http.server 8765` then open http://localhost:8765 (Demo mode works on any browser).

Also: dashboard with G-meter, GPS trip recorder (stored on the phone), read-only check-engine codes, and extra sounds.
