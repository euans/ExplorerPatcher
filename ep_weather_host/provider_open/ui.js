/*
 * Flyout rendering and the host protocol for the weather providers.
 *
 * ep_weather_host injects, before this script runs:
 *   window.EP_CFG   { provider, term, lang, unit: 'C'|'F', apiKey, geo, iconSize, textScale,
 *                     layout: 0 compact | 1 detailed | 2 chart | 3 minimal, days: 3|5|7|10, timeFmt: 0 Windows | 1 12-hour | 2 24-hour }
 *   window.EP_ICONS { '<icon key>': 'data:image/png;base64,...' }     icons shown in the flyout
 *   window.EP_ICONS_TASKBAR                                           icons for the taskbar widget (absent = same as EP_ICONS)
 *   window.EP_ICONS_TASKBAR_PIXEL                                     true = draw the taskbar icon without smoothing
 *   window.EP_ICONS_MONO                                              true = flyout icons are white only (inverted on the light theme)
 * and then polls window.ep_weather_poll() until it stops returning "ep_pending". Possible results:
 *   "ep_pending"                         still working
 *   "ep_error:<kind>:<message>"          could not get data -> host shows its generic error page
 *   "<dir>#<height>#<temp>#<unit>#<condition>#<location>#<hex>"
 *                                        the host parses this for the taskbar widget; <hex> is the taskbar icon as
 *                                        premultiplied BGRA pixels (iconSize x iconSize), hex encoded.
 *                                        <height> is the page's own height (the layouts differ in height, and so does the
 *                                        number of forecast days) in the host's unit: css px * 367 / 353.
 */
(function () {
    'use strict';
    const cfg = window.EP_CFG;
    const icons = window.EP_ICONS || {};
    const taskbarIcons = window.EP_ICONS_TASKBAR || icons;
    if (window.EP_ICONS_MONO) document.documentElement.classList.add('mono-icons');
    const $ = (id) => document.getElementById(id);
    const HEIGHT_UNIT = 367 / 353;      // the host maps a reported 367 to its default flyout height of 353 px
    const MAX_HEIGHT = 720;
    const WATCHDOG_MS = 45000;

    let result = null;                  // final string handed to the host
    let pageHeight = 367;               // reported with the result, measured after the page is built

    const rtl = /^(ar|he|iw|fa|ur|ps|sd|ug|yi|dv|ckb)(-|_|$)/i.test(cfg.lang || '');
    const lang = (() => {
        try { return Intl.DateTimeFormat.supportedLocalesOf([cfg.lang]).length ? cfg.lang : 'en'; } catch (e) { return 'en'; }
    })();
    const fahrenheit = cfg.unit === 'F';
    const layout = [0, 1, 2, 3].indexOf(+cfg.layout) >= 0 ? +cfg.layout : 0;
    const timeMode = [0, 1, 2].indexOf(+cfg.timeFmt) >= 0 ? +cfg.timeFmt : 0;
    const LAYOUT_CLASS = ['compact', 'detailed', 'chart', 'minimal'];
    const nDays = [3, 5, 7, 10].indexOf(+cfg.days) >= 0 ? +cfg.days : 5;

    // Labels and Open-Meteo condition names in the chosen language (English when there is no translation, see i18n.js).
    const T = window.EP_I18N ? window.EP_I18N.forLanguage(cfg.lang) : { ui: null, translate: (s) => s };
    const ui = Object.assign({
        feels: 'Feels like', humidity: 'Humidity', wind: 'Wind', pressure: 'Pressure', now: 'Now', today: 'Today',
        dataBy: 'Weather data by ', updated: 'Updated ', dirs: ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'],
        visibility: 'Visibility', uv: 'UV index', dewPoint: 'Dew point', precip: 'Precipitation', temperature: 'Temperature',
        sunrise: 'Sunrise', sunset: 'Sunset', low: 'Low', high: 'High', gusts: 'gusts', barNote: "Bars show each day's low to high on one shared scale ({lo} to {hi})."
    }, T.ui);

    // ------------------------------------------------------------ formatting

    const deg = (c) => Math.round(fahrenheit ? c * 9 / 5 + 32 : c);
    const unitLabel = () => '°' + (fahrenheit ? 'F' : 'C');
    const isNum = (v) => typeof v === 'number' && isFinite(v);
    // Hours: follow Windows' language (default), or force 12 / 24 hour.
    const hourOpts = timeMode === 2 ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
        : timeMode === 1 ? { hour: 'numeric', hour12: true } : { hour: 'numeric' };
    const stampOpts = timeMode === 2 ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
        : timeMode === 1 ? { hour: 'numeric', minute: '2-digit', hour12: true } : { hour: 'numeric', minute: '2-digit' };
    const hourFmt = new Intl.DateTimeFormat(lang, Object.assign({ timeZone: 'UTC' }, hourOpts));
    const dayFmt = new Intl.DateTimeFormat(lang, { weekday: 'short', timeZone: 'UTC' });

    const speed = (kph) => !isNum(kph) ? null : (fahrenheit ? Math.round(kph / 1.609) + ' mph' : Math.round(kph) + ' km/h');
    const speedNum = (kph) => fahrenheit ? kph / 1.609 : kph;
    const distance = (km) => {
        if (!isNum(km)) return null;
        const v = fahrenheit ? km / 1.609 : km;
        return (v < 10 ? v.toFixed(1) : Math.round(v)) + (fahrenheit ? ' mi' : ' km');
    };

    function wind(m) {
        const s = speed(m.windKph);
        if (s === null) return '–';
        return s + (isNum(m.windDir) ? ' ' + ui.dirs[Math.round(m.windDir / 45) % 8] : '');
    }

    function pressure(m) {
        if (!isNum(m.pressureHpa)) return '–';
        return fahrenheit ? (m.pressureHpa * 0.02953).toFixed(2) + ' inHg' : Math.round(m.pressureHpa) + ' hPa';
    }

    function clean(s) {   // keep the host's '#'-separated string and its JSON wrapper intact
        return String(s === null || s === undefined ? '' : s).replace(/[#"\\\u0000-\u001f]/g, ' ').trim();
    }

    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

    function el(tag, className, text) {
        const e = document.createElement(tag);
        if (className) e.className = className;
        if (text !== undefined) e.textContent = text;
        return e;
    }

    function iconImg(key, alt) {
        const img = el('img');
        img.src = icons[key] || icons.cloudy || '';
        img.alt = alt || '';
        return img;
    }

    const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
    const dayLong = new Intl.DateTimeFormat(lang, { weekday: 'long', timeZone: 'UTC' });

    // Hover text (native tooltips can reach beyond the small flyout): what a day's bar or tile stands for.
    function dayTip(m, dd) {
        const lines = [dayLong.format(dd.t), ui.low + ' ' + deg(dd.loC) + '° · ' + ui.high + ' ' + deg(dd.hiC) + '°'];
        if (isNum(dd.pop)) lines.push(ui.precip + ': ' + Math.round(dd.pop) + '%');
        if (dd.text) lines.push(T.translate(dd.text));
        return lines.join('\n');
    }

    function hourTip(h) {
        const lines = [hourFmt.format(h.t) + ' · ' + deg(h.tempC) + '°'];
        if (isNum(h.pop)) lines.push(ui.precip + ': ' + Math.round(h.pop) + '%');
        if (speed(h.windKph) !== null) lines.push(ui.wind + ': ' + speed(h.windKph));
        return lines.join('\n');
    }

    // ------------------------------------------------------------ shared pieces

    // Icon, temperature, condition and place. `rows` is an optional list of [label, value] facts below them.
    function nowBlock(m, rows) {
        const s = el('section', 'now');
        const main = el('div', 'now-main');
        const img = iconImg(m.icon);
        img.className = 'now-icon';
        main.appendChild(img);
        const t = el('div', 'now-temp');
        t.appendChild(document.createTextNode(String(deg(m.tempC))));
        t.appendChild(el('small', '', unitLabel()));
        main.appendChild(t);
        s.appendChild(main);
        s.appendChild(el('div', 'now-text', T.translate(m.text)));
        s.appendChild(el('div', 'now-place', m.place));
        if (rows && rows.length) {
            const dl = el('dl', 'facts');
            rows.forEach(r => { dl.appendChild(el('dt', '', r[0])); dl.appendChild(el('dd', '', r[1])); });
            s.appendChild(dl);
        }
        return s;
    }

    function basicFacts(m) {
        return [
            [ui.feels, isNum(m.feelsC) ? deg(m.feelsC) + '°' : null],
            [ui.humidity, isNum(m.humidity) ? Math.round(m.humidity) + '%' : null],
            [ui.wind, wind(m)],
            [ui.pressure, pressure(m)]
        ].filter(r => r[1] !== null);
    }

    function hourlyStrip(m) {
        const box = el('div', 'hourly');
        m.hourly.slice(0, 8).forEach((h, i) => {
            const d = el('div', 'hour');
            d.title = hourTip(h);
            d.appendChild(el('div', 't', i === 0 && h.t > m.nowLocal - 45 * 60000 && h.t <= m.nowLocal + 15 * 60000 ? ui.now : hourFmt.format(h.t)));
            d.appendChild(iconImg(h.icon));
            d.appendChild(el('div', 'v', deg(h.tempC) + '°'));
            d.appendChild(el('div', 'p', h.pop ? h.pop + '%' : ''));
            box.appendChild(d);
        });
        return box;
    }

    function dayName(m, dd) {
        const isToday = dayOf(dd.t) === dayOf(m.nowLocal);
        return isToday && (lang.slice(0, 2) === 'en' || T.translated) ? ui.today : dayFmt.format(dd.t);
    }

    // One row per day: the bar runs from the day's low to its high, on one scale shared by all rows.
    function dailyList(m, withNote) {
        const days = m.daily;
        const two = withNote && days.length > 5;     // 7 or 10 days in the detailed layout: two columns
        const box = el('div', two ? 'daily two' : 'daily');
        const rows = Math.ceil(days.length / 2);
        if (two) box.style.gridTemplateRows = 'repeat(' + rows + ', 33px)';
        const lowest = Math.min.apply(null, days.map(d => d.loC));
        const highest = Math.max.apply(null, days.map(d => d.hiC));
        const span = Math.max(1, highest - lowest);
        days.forEach(dd => {
            const row = el('div', 'day');
            row.title = dayTip(m, dd);
            row.appendChild(el('div', 'd', dayName(m, dd)));
            row.appendChild(iconImg(dd.icon, T.translate(dd.text)));
            row.appendChild(el('div', 'p', dd.pop ? dd.pop + '%' : ''));
            const bar = el('div', 'bar');
            const fill = el('i');
            fill.style.left = ((dd.loC - lowest) / span * 100) + '%';
            fill.style.right = (100 - (dd.hiC - lowest) / span * 100) + '%';
            bar.appendChild(fill);
            row.appendChild(bar);
            const r = el('div', 'r');
            r.appendChild(el('b', '', deg(dd.hiC) + '°'));
            r.appendChild(el('span', '', deg(dd.loC) + '°'));
            row.appendChild(r);
            box.appendChild(row);
        });
        if (withNote && days.length) {
            const note = el('div', 'note', ui.barNote.replace('{lo}', deg(lowest) + '°').replace('{hi}', deg(highest) + '°'));
            if (two) note.style.gridRow = String(rows + 1);
            box.appendChild(note);
        }
        return box;
    }

    function footer(m) {
        const f = el('footer');
        const left = el('span');
        left.appendChild(document.createTextNode(ui.dataBy));
        const a = el('a', '', m.source.name);
        a.href = m.source.url;
        left.appendChild(a);
        f.appendChild(left);
        f.appendChild(el('span', '', ui.updated + new Date().toLocaleTimeString(lang, stampOpts)));
        return f;
    }

    // ------------------------------------------------------------ layout: detailed

    function factTiles(m) {
        const tiles = el('div', 'tiles');
        const gust = isNum(m.gustKph) && isNum(m.windKph) && m.gustKph > m.windKph + 3 ? speed(m.gustKph) : null;
        const today = m.daily[0];
        const dew = isNum(m.dewPointC) ? (m.dewPointEstimated ? '≈ ' : '') + deg(m.dewPointC) + '°' : null;
        [
            [ui.feels, isNum(m.feelsC) ? deg(m.feelsC) + '°' : null],
            [ui.humidity, isNum(m.humidity) ? Math.round(m.humidity) + '%' : null],
            [ui.wind, wind(m), gust ? ui.gusts + ' ' + gust : null],
            [ui.pressure, pressure(m)],
            [ui.visibility, distance(m.visibilityKm)],
            [ui.uv, isNum(m.uvIndex) ? String(Math.round(m.uvIndex * 10) / 10) : null],
            [ui.dewPoint, dew],
            [ui.precip, today && isNum(today.pop) ? Math.round(today.pop) + '%' : null]
        ].forEach(r => {
            if (r[1] === null || r[1] === '–') return;
            const t = el('div', 'tile');
            t.appendChild(el('div', 'k', r[0]));
            const v = el('div', 'v', r[1]);
            if (r[2]) v.appendChild(el('small', '', r[2]));
            t.appendChild(v);
            tiles.appendChild(t);
        });
        return tiles;
    }

    // ------------------------------------------------------------ layout: chart

    // Smooth line through the points (Catmull-Rom turned into cubic Beziers).
    function smoothPath(pts) {
        const f = (n) => n.toFixed(1);
        if (pts.length < 3) return pts.map((p, i) => (i ? 'L' : 'M') + f(p[0]) + ' ' + f(p[1])).join(' ');
        let d = 'M' + f(pts[0][0]) + ' ' + f(pts[0][1]);
        for (let i = 0; i < pts.length - 1; i++) {
            const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
            d += ' C' + f(p1[0] + (p2[0] - p0[0]) / 6) + ' ' + f(p1[1] + (p2[1] - p0[1]) / 6) + ' ' +
                f(p2[0] - (p3[0] - p1[0]) / 6) + ' ' + f(p2[1] - (p3[1] - p1[1]) / 6) + ' ' + f(p2[0]) + ' ' + f(p2[1]);
        }
        return d;
    }

    // `kind` is 'temp', 'rain' or 'wind'; `points` are the hourly entries to draw.
    function chartSvg(points, kind) {
        const W = 637, H = 150, padX = 18, top = 26, base = 126;
        const n = points.length;
        if (!n) return '';
        const xs = (i) => n === 1 ? W / 2 : padX + i * (W - 2 * padX) / (n - 1);
        // Hourly data gets a label every third hour, 3-hourly data one per point.
        const step = n > 1 && points[1].t - points[0].t <= 5400000 ? 3 : 1;
        const labelled = (i) => i % step === 0;
        let body = '<line class="base" x1="' + padX + '" y1="' + base + '" x2="' + (W - padX) + '" y2="' + base + '"/>';
        let cls = 'chart';
        if (kind === 'rain') {
            cls += ' rain';
            const bw = Math.min(24, (W - 2 * padX) / n * 0.7);
            points.forEach((p, i) => {
                const pop = isNum(p.pop) ? Math.max(0, Math.min(100, p.pop)) : 0;
                const h = pop / 100 * (base - top);
                body += '<rect class="bar" x="' + (xs(i) - bw / 2).toFixed(1) + '" y="' + (base - h).toFixed(1) + '" width="' + bw.toFixed(1) +
                    '" height="' + h.toFixed(1) + '" rx="3"/>';
                if (labelled(i) && pop > 0) body += '<text class="val" x="' + xs(i).toFixed(1) + '" y="' + (base - h - 5).toFixed(1) + '" text-anchor="middle">' + Math.round(pop) + '%</text>';
            });
        } else {
            const vals = points.map(p => kind === 'wind' ? speedNum(p.windKph) : p.tempC);
            const min = Math.min.apply(null, vals), max = Math.max.apply(null, vals);
            const y = (v) => base - 10 - (v - min) / (max - min || 1) * (base - top - 18);
            const pts = vals.map((v, i) => [xs(i), y(v)]);
            if (kind === 'wind') cls += ' wind';
            const line = smoothPath(pts);
            body += '<path class="area" d="' + line + ' L' + pts[n - 1][0].toFixed(1) + ' ' + base + ' L' + pts[0][0].toFixed(1) + ' ' + base + ' Z"/>';
            body += '<path class="line" d="' + line + '"/>';
            vals.forEach((v, i) => {
                if (!labelled(i)) return;
                const shown = kind === 'wind' ? Math.round(v) : deg(points[i].tempC);
                body += '<text class="val" x="' + pts[i][0].toFixed(1) + '" y="' + (pts[i][1] - 7).toFixed(1) + '" text-anchor="middle">' + shown + '</text>';
            });
        }
        points.forEach((p, i) => {
            if (labelled(i)) body += '<text x="' + xs(i).toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle">' + esc(hourFmt.format(p.t)) + '</text>';
        });
        return '<svg class="' + cls + '" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">' + body + '</svg>';
    }

    // The hours the chart draws: the next 24 hours, or one whole day when a day tile is picked.
    function chartHours(m, picked) {
        if (!picked) {
            const first = m.hourly[0];
            return first ? m.hourly.filter(h => h.t <= first.t + 24 * 3600000) : [];
        }
        return (m.hourlyAll || []).filter(h => dayOf(h.t) === picked);
    }

    function chartPanel(m, state, redrawTiles) {
        const box = el('div', 'chartbox');
        const tabs = el('div', 'tabs');
        const view = el('div');
        const hasWind = m.hourly.some(h => isNum(h.windKph));
        const hasRain = m.hourly.some(h => isNum(h.pop));
        const defs = [['temp', ui.temperature, true], ['rain', ui.precip, hasRain], ['wind', ui.wind, hasWind]].filter(d => d[2]);
        const buttons = {};
        function draw() {
            view.innerHTML = chartSvg(chartHours(m, state.picked), state.tab);
            Object.keys(buttons).forEach(k => buttons[k].classList.toggle('on', k === state.tab));
            redrawTiles();
        }
        defs.forEach(d => {
            const b = el('button', '', d[1]);
            b.type = 'button';
            b.onclick = () => { state.tab = d[0]; draw(); };
            buttons[d[0]] = b;
            tabs.appendChild(b);
        });
        if (!buttons[state.tab]) state.tab = 'temp';
        box.appendChild(tabs);
        box.appendChild(view);
        box.draw = draw;
        return box;
    }

    function dayTiles(m, state) {
        const row = el('div', 'tilesrow');
        const n = m.daily.length;
        const perRow = n > 7 ? Math.ceil(n / 2) : n;
        row.style.gridTemplateColumns = 'repeat(' + perRow + ', 1fr)';
        const todayKey = dayOf(m.nowLocal);
        const tiles = [];
        m.daily.forEach(dd => {
            const key = dayOf(dd.t);
            const t = el('div', 'dtile');
            t.title = dayTip(m, dd);
            t.appendChild(el('div', 'd', dayName(m, dd)));
            t.appendChild(iconImg(dd.icon, T.translate(dd.text)));
            const r = el('div', 'r');
            r.appendChild(el('b', '', deg(dd.hiC) + '°'));
            r.appendChild(el('span', '', deg(dd.loC) + '°'));
            t.appendChild(r);
            const hours = key === todayKey ? 1 : (m.hourlyAll || []).filter(h => dayOf(h.t) === key).length;
            if (hours >= 3 || key === todayKey) {
                t.classList.add('pick');
                t.onclick = () => { state.picked = key === todayKey ? null : key; state.redraw(); };
            }
            t.dataset.key = key === todayKey ? '' : key;
            tiles.push(t);
            row.appendChild(t);
        });
        row.mark = () => tiles.forEach(t => t.classList.toggle('on', t.dataset.key === (state.picked || '')));
        return row;
    }

    // ------------------------------------------------------------ layout: minimal (dense)

    // As much as fits in as little room as possible: no cards, no big icons. A one-line summary, every fact the
    // source has in a four-column grid, twelve hours as a table and one text row per day.
    function minimal(app, m) {
        const head = el('div', 'm-head');
        head.appendChild(iconImg(m.icon));
        head.appendChild(el('span', 'm-temp', deg(m.tempC) + unitLabel()));
        const txt = el('div', 'm-txt');
        txt.appendChild(el('b', '', T.translate(m.text)));
        txt.appendChild(el('span', '', m.place));
        head.appendChild(txt);
        app.appendChild(head);

        const sunFmt = new Intl.DateTimeFormat(lang, Object.assign({ timeZone: 'UTC' }, stampOpts));
        const gust = isNum(m.gustKph) && isNum(m.windKph) && m.gustKph > m.windKph + 3 ? speed(m.gustKph) : null;
        const today = m.daily[0];
        const facts = el('div', 'm-facts');
        [
            [ui.feels, isNum(m.feelsC) ? deg(m.feelsC) + '°' : null],
            [ui.humidity, isNum(m.humidity) ? Math.round(m.humidity) + '%' : null],
            [ui.wind, speed(m.windKph) === null ? null : wind(m)],
            [ui.gusts.charAt(0).toUpperCase() + ui.gusts.slice(1), gust],
            [ui.pressure, isNum(m.pressureHpa) ? pressure(m) : null],
            [ui.visibility, distance(m.visibilityKm)],
            [ui.uv, isNum(m.uvIndex) ? String(Math.round(m.uvIndex * 10) / 10) : null],
            [ui.dewPoint, isNum(m.dewPointC) ? (m.dewPointEstimated ? '≈ ' : '') + deg(m.dewPointC) + '°' : null],
            [ui.precip, today && isNum(today.pop) ? Math.round(today.pop) + '%' : null],
            [ui.sunrise, isNum(m.sunriseT) ? sunFmt.format(m.sunriseT) : null],
            [ui.sunset, isNum(m.sunsetT) ? sunFmt.format(m.sunsetT) : null]
        ].forEach(r => {
            if (r[1] === null) return;
            const f = el('div', 'mf');
            f.appendChild(el('span', '', r[0]));
            f.appendChild(el('b', '', r[1]));
            facts.appendChild(f);
        });
        app.appendChild(facts);

        const hours = el('div', 'm-hours');
        m.hourly.slice(0, 12).forEach((h, i) => {
            const c = el('div', 'mh');
            c.title = hourTip(h);
            c.appendChild(el('div', 't', i === 0 && h.t > m.nowLocal - 45 * 60000 && h.t <= m.nowLocal + 15 * 60000 ? ui.now : hourFmt.format(h.t)));
            c.appendChild(iconImg(h.icon));
            c.appendChild(el('div', 'v', deg(h.tempC) + '°'));
            c.appendChild(el('div', 'p', h.pop ? h.pop + '%' : ''));
            c.appendChild(el('div', 'w', speed(h.windKph) || ''));
            hours.appendChild(c);
        });
        app.appendChild(hours);

        const days = m.daily;
        const lowest = Math.min.apply(null, days.map(d => d.loC));
        const span = Math.max(1, Math.max.apply(null, days.map(d => d.hiC)) - lowest);
        const list = el('div', days.length > 5 ? 'm-days two' : 'm-days');
        list.style.gridTemplateRows = 'repeat(' + (days.length > 5 ? Math.ceil(days.length / 2) : days.length) + ', 24px)';
        days.forEach(dd => {
            const row = el('div', 'md');
            row.title = dayTip(m, dd);
            row.appendChild(el('div', 'd', dayName(m, dd)));
            row.appendChild(iconImg(dd.icon, T.translate(dd.text)));
            row.appendChild(el('div', 'c', T.translate(dd.text)));
            row.appendChild(el('div', 'p', dd.pop ? dd.pop + '%' : ''));
            const bar = el('div', 'bar');
            const fill = el('i');
            fill.style.left = ((dd.loC - lowest) / span * 100) + '%';
            fill.style.right = (100 - (dd.hiC - lowest) / span * 100) + '%';
            bar.appendChild(fill);
            row.appendChild(bar);
            const r = el('div', 'r');
            r.appendChild(el('b', '', deg(dd.hiC) + '°'));
            r.appendChild(el('span', '', deg(dd.loC) + '°'));
            row.appendChild(r);
            list.appendChild(row);
        });
        app.appendChild(list);
    }

    // ------------------------------------------------------------ rendering

    // Natural height of the page in css px (without the text-size zoom, which the host applies itself).
    function measure() {
        const app = $('app');
        const zoom = document.body.style.zoom, h0 = app.style.height;
        document.body.style.zoom = '';
        app.style.height = 'auto';
        const h = Math.ceil(app.getBoundingClientRect().height);
        app.style.height = h0;
        document.body.style.zoom = zoom;
        return Math.max(layout === 0 ? 330 : 300, Math.min(MAX_HEIGHT, h));
    }

    function render(m) {
        m = Object.assign({}, m, { daily: m.daily.slice(0, nDays) });
        const app = $('app');
        app.textContent = '';
        app.className = 'layout-' + LAYOUT_CLASS[layout];
        if (layout === 3) {
            minimal(app, m);
        } else if (layout === 1) {
            const top = el('section', 'top');
            top.appendChild(nowBlock(m, null));
            top.appendChild(factTiles(m));
            app.appendChild(top);
            app.appendChild(hourlyStrip(m));
            app.appendChild(dailyList(m, true));
        } else if (layout === 2) {
            const top = el('section', 'top');
            top.appendChild(nowBlock(m, null));
            const stats = el('div', 'stats');
            const today = m.daily[0];
            [[ui.precip, today && isNum(today.pop) ? Math.round(today.pop) + '%' : null], [ui.humidity, isNum(m.humidity) ? Math.round(m.humidity) + '%' : null], [ui.wind, wind(m)]]
                .forEach(r => {
                    if (r[1] === null || r[1] === '–') return;
                    const line = el('div');
                    line.appendChild(el('span', '', r[0]));
                    line.appendChild(el('b', '', r[1]));
                    stats.appendChild(line);
                });
            top.appendChild(stats);
            app.appendChild(top);
            const state = { tab: 'temp', picked: null, redraw: null };
            const tilesRow = dayTiles(m, state);
            const panel = chartPanel(m, state, () => tilesRow.mark());
            state.redraw = () => panel.draw();
            app.appendChild(panel);
            app.appendChild(tilesRow);
            panel.draw();
        } else {
            app.appendChild(nowBlock(m, basicFacts(m)));
            const fc = el('section', 'fc');
            fc.appendChild(hourlyStrip(m));
            fc.appendChild(dailyList(m, false));
            app.appendChild(fc);
        }
        app.appendChild(footer(m));
        app.hidden = false;
        pageHeight = Math.round(measure() * HEIGHT_UNIT);
    }

    // Shown for configuration problems the user can fix (missing / rejected API key, unsupported place).
    function renderMessage(title, body) {
        $('msgIcon').src = icons.cloudy || '';
        $('msgTitle').textContent = title;
        $('msgBody').innerHTML = '';
        body.forEach(part => $('msgBody').appendChild(typeof part === 'string' ? document.createTextNode(part) : part));
        $('msg').hidden = false;
    }

    // ------------------------------------------------------------ taskbar payload

    const HEX = Array.from({ length: 256 }, (_, i) => (i < 16 ? '0' : '') + i.toString(16));

    async function iconHex(key, size) {
        const img = new Image();
        img.src = taskbarIcons[key] || taskbarIcons.cloudy;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = size;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        // Pixel art is scaled with nearest neighbour so the squares stay sharp.
        ctx.imageSmoothingEnabled = !window.EP_ICONS_TASKBAR_PIXEL;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, size, size);
        const px = ctx.getImageData(0, 0, size, size).data;
        const out = new Array(px.length);
        for (let i = 0; i < px.length; i += 4) {      // RGBA -> premultiplied BGRA
            const a = px[i + 3];
            out[i] = HEX[(px[i + 2] * a + 127) / 255 | 0];
            out[i + 1] = HEX[(px[i + 1] * a + 127) / 255 | 0];
            out[i + 2] = HEX[(px[i] * a + 127) / 255 | 0];
            out[i + 3] = HEX[a];
        }
        return out.join('');
    }

    function payload(temp, unit, text, place, hex) {
        return [rtl ? 'rtl' : 'ltr', pageHeight, clean(temp), clean(unit), clean(text), clean(place), hex].join('#');
    }

    // ------------------------------------------------------------ flow

    const PROVIDER_NAMES = { 2: 'Open-Meteo', 3: 'National Weather Service', 4: 'wttr.in', 5: 'OpenWeatherMap', 6: 'WeatherAPI.com' };

    async function softError(err) {
        const name = PROVIDER_NAMES[cfg.provider] || 'The weather provider';
        const settings = 'Open ExplorerPatcher Properties → Weather and ';
        let title, short, body;
        if (err.kind === 'key') {
            const missing = !cfg.apiKey;
            title = missing ? 'API key needed' : 'API key problem';
            short = missing ? 'API key needed' : 'API key rejected';
            body = [name + (missing ? ' needs an API key. ' : ' did not accept the API key. ') + settings +
                (missing ? 'enter your ' + name + ' key, or choose a provider that needs no key.' : 'check the ' + name + ' key. ' + (err.message || ''))];
        } else {
            title = err.kind === 'unsupported' ? 'Not available here' : 'Location not found';
            short = title;
            body = [err.message + '. ' + settings + 'change the location or provider.'];
        }
        renderMessage(title, body);
        pageHeight = 367;
        result = payload('--', '', short, name, await iconHex('cloudy', cfg.iconSize));
    }

    async function run() {
        try {
            const m = await window.EPW.fetchWeather(cfg);
            render(m);
            result = payload(deg(m.tempC), unitLabel(), T.translate(m.text), m.place, await iconHex(m.icon, cfg.iconSize));
        } catch (err) {
            try {
                if (err && (err.kind === 'key' || err.kind === 'location' || err.kind === 'unsupported')) await softError(err);
                else result = 'ep_error:' + clean(err && err.kind) + ':' + clean(err && err.message);
            } catch (e2) {
                result = 'ep_error:internal:' + clean(e2 && e2.message);
            }
        }
    }

    if (cfg.textScale && cfg.textScale !== 100) document.body.style.zoom = cfg.textScale / 100;
    document.documentElement.dir = rtl ? 'rtl' : 'ltr';
    const started = Date.now();
    run();

    window.ep_weather_poll = function () {
        if (result !== null) return result;
        if (Date.now() - started > WATCHDOG_MS) return 'ep_error:network:timed out';
        return 'ep_pending';
    };
})();
