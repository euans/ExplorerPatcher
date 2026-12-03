// Assembles the flyout page exactly the way ep_weather_provider_open.c does at runtime and writes it to
// test/preview.html, so it can be opened in any browser while iterating on weather.html / ui.js.
//
//   node test/build_preview.js [provider=2] [term="Chicago, IL"] [unit=C] [apiKey=] [dark] [fixed] [lang=de] [layout=0|1|2] [days=3|5|7|10] [timefmt=0|1|2] [snap=file.json]
//   snap=<file> uses a saved model instead of calling the weather API (handy where there is no network).
//
// Providers: 2 Open-Meteo, 3 NWS, 4 wttr.in, 5 OpenWeatherMap, 6 WeatherAPI.com
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const [provider = '2', term = 'Chicago, IL', unit = 'C', apiKey = ''] = process.argv.slice(2);
const dark = process.argv.includes('dark');
const fixed = process.argv.includes('fixed');   // clamp to the flyout's real 673x353 size
const lang = (process.argv.find(a => a.startsWith('lang=')) || 'lang=en').slice(5);
const snap = ((process.argv.find(a => a.startsWith('snap=')) || '').slice(5)) || null;
const opt = (name, dflt) => +((process.argv.find(a => a.startsWith(name + '=')) || name + '=' + dflt).split('=')[1]);

const icons = {};
for (const f of fs.readdirSync(path.join(root, 'icons')).filter(f => f.endsWith('.png'))) {
    icons[f.slice(0, -4)] = 'data:image/png;base64,' + fs.readFileSync(path.join(root, 'icons', f)).toString('base64');
}
const cfg = { provider: +provider, term, lang, unit, apiKey, geo: false, iconSize: 48, textScale: 100,
    layout: opt('layout', 0), days: opt('days', 5), timeFmt: opt('timefmt', 0) };
// '<' is escaped so a value can never close the <script> element (the host does the same).
const json = (o) => JSON.stringify(o).replace(/</g, '\\u003c');
const scripts = '<script>window.EP_CFG=' + json(cfg) + ';window.EP_ICONS=' + json(icons) + ';</script>\n' +
    '<script>' + fs.readFileSync(path.join(root, 'providers.js'), 'utf8') + '</script>\n' +
    (snap ? '<script>window.EPW.fetchWeather=async()=>(' + fs.readFileSync(snap, 'utf8') + ');</script>\n' : '') +
    '<script>' + fs.readFileSync(path.join(root, 'i18n.js'), 'utf8') + '</script>\n' +
    '<script>' + fs.readFileSync(path.join(root, 'ui.js'), 'utf8') + '</script>\n' +
    // preview only: show what the host would receive, and paint a stand-in for the Mica window
    '<script>setInterval(function(){var r=window.ep_weather_poll();if(r!=="ep_pending"){clearInterval(this);' +
    'document.title=r.length>160?r.slice(0,160)+"...("+r.length+" chars)":r;' +
    // size the page like the host sizes the flyout: the reported height is css px * 367 / 353
    'var h=parseInt(r.split("#")[1],10);if(h>0){var px=Math.round(h*353/367)+"px";document.documentElement.style.height=px;document.body.style.height=px;document.documentElement.style.background="#202020";}}},300)</script>';
let html = fs.readFileSync(path.join(root, 'weather.html'), 'utf8').replace('<!--EP_SCRIPT-->', () => scripts);
// The host emulates prefers-color-scheme; a static file cannot, so "dark" forces the dark tokens (appended
// last so they win the cascade).
html = html.replace('</style>', () => 'html{background:' + (dark ? '#202020' : '#f3f3f3') + ' !important}' +
    (dark ? ':root{--text:#f3f3f3;--muted:#a7abb2;--card:rgba(255,255,255,.06);--line:rgba(255,255,255,.12);--accent:#43a7ff;--warn:#ffb15c;--warm:#f2b01e;--warm-bg:rgba(242,176,30,.20);--rain-bg:rgba(67,167,255,.38)}'
        : ':root{--text:#1a1a1a;--muted:#5f6368;--card:rgba(0,0,0,.045);--line:rgba(0,0,0,.10);--accent:#096bda;--warn:#b85c00;--warm:#d98f00;--warm-bg:rgba(217,143,0,.16);--rain-bg:rgba(9,107,218,.28)}') +
    (fixed ? 'html,body{width:673px;height:353px;outline:1px solid #f0f}' : '') + '</style>');
fs.writeFileSync(path.join(__dirname, 'preview.html'), html);
console.log('wrote test/preview.html (' + html.length + ' chars)');
