/**
 * Netlify Function: PVGIS proxy for GreenHub Copilot
 *
 * The EU's PVGIS service does not send CORS headers, so browsers cannot call
 * it directly. This function fetches either
 *   - a typical meteorological year (type=tmy, default), or
 *   - the terrain horizon profile (type=horizon)
 * for a latitude/longitude, and returns a compact JSON the simulator uses.
 *
 * The TMY reply shrinks from about 1.3 MB to roughly 200 KB: only the five
 * columns the model needs, as numeric arrays in calendar order.
 *
 * If PVGIS fails for any reason (maintenance, timeout, bad data), the weather
 * year comes from the Open-Meteo historical archive instead (ERA5 reanalysis,
 * worldwide). A typical year is built the PVGIS way: for each month, the year
 * from the last three whose sunlight and temperature are closest to the average.
 * The horizon has no backup; the simulator then runs without terrain.
 *
 * Open-Meteo's free tier limits calls per minute and per day, so backup years
 * are shared between neighbours: when PVGIS fails, the function redirects to
 * ?lat=..&lon=..&source=backup with the coordinates rounded to 0.1 degree
 * (about 10 km, the size of Open-Meteo's own grid). Netlify's CDN caches that
 * one URL, so each cell costs one Open-Meteo lookup, however many people in
 * it use the simulator.
 *
 * Data: PVGIS (c) European Union, Joint Research Centre.
 *       Open-Meteo.com, CC BY 4.0, based on Copernicus ERA5.
 */

const https = require('https');

const PVGIS_BASE = 'https://re.jrc.ec.europa.eu/api/v5_2';
const OPEN_METEO_BASE = 'https://archive-api.open-meteo.com/v1/archive';
// Netlify stops synchronous functions at 10 s: PVGIS gets 5 s, leaving room for the backup.
const PVGIS_TIMEOUT_MS = 5000;
const OPEN_METEO_TIMEOUT_MS = 4500;
// The three latest full years. Open-Meteo bills by data volume (ten years would
// use a fifth of its per-minute allowance in one lookup) and more years also
// take longer than the time left after PVGIS. Months that are still incomplete
// early in January are skipped by the selection below.
const OPEN_METEO_YEARS = 3;
const BACKUP_CELL_DEG = 0.1;
const BACKUP_CACHE_S = 21600;   // 6 h, so the site returns to PVGIS soon after it recovers
const memo = new Map();         // backup years kept while this function instance stays warm
const MEMO_MAX = 40;
const HOURS = 8760;
const MONTH_START_DOY = [1, 32, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335];
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

class WeatherError extends Error {}

function jsonResponse(statusCode, body, extraHeaders) {
    return {
        statusCode,
        headers: Object.assign({
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': 'Content-Type',
            'Access-Control-Allow-Methods': 'GET, OPTIONS',
            'Content-Type': 'application/json'
        }, extraHeaders || {}),
        body: JSON.stringify(body)
    };
}

function fetchJson(url, timeoutMs, serviceName) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { headers: { 'User-Agent': 'RenewableEnergyNexus-GreenHubCopilot/1.0' } }, (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                let parsed = null;
                try { parsed = JSON.parse(data); } catch (e) { /* PVGIS sends plain text or HTML on some errors */ }
                resolve({ status: res.statusCode, json: parsed, text: data });
            });
        });
        req.setTimeout(timeoutMs, () => req.destroy(new Error(`${serviceName} did not answer in time`)));
        req.on('error', reject);
    });
}

function parseCoordinate(value, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < min || n > max) return null;
    return Math.round(n * 100) / 100;   // ~1 km; also makes responses cacheable
}

function pvgisError(result) {
    // PVGIS answers maintenance with a redirect to an HTML notice page
    if (result.status >= 300 && result.status < 400) return 'PVGIS is temporarily unavailable';
    const msg = (result.json && (result.json.message || result.json.error)) || String(result.text || '').slice(0, 300);
    return msg || `PVGIS returned HTTP ${result.status}`;
}

// Resolves to the simulator's weather object, or throws.
async function pvgisTmy(lat, lon) {
    const url = `${PVGIS_BASE}/tmy?lat=${lat}&lon=${lon}&outputformat=json`;
    const result = await fetchJson(url, PVGIS_TIMEOUT_MS, 'PVGIS');
    if (result.status !== 200 || !result.json || !result.json.outputs) {
        throw new WeatherError(pvgisError(result));
    }

    const rows = result.json.outputs.tmy_hourly || [];
    if (rows.length !== HOURS) {
        throw new WeatherError(`Expected ${HOURS} hourly rows from PVGIS, got ${rows.length}`);
    }

    // Put every row at index (dayOfYear - 1) * 24 + hour, whatever year it came from.
    const ghi = new Array(HOURS).fill(null);
    const dni = new Array(HOURS).fill(null);
    const dhi = new Array(HOURS).fill(null);
    const tAmb = new Array(HOURS).fill(null);
    const ws = new Array(HOURS).fill(null);

    for (const row of rows) {
        const stamp = String(row['time(UTC)'] || '');
        const month = Number(stamp.slice(4, 6));
        const day = Number(stamp.slice(6, 8));
        const hour = Number(stamp.slice(9, 11));
        if (!month || !day || month > 12 || hour > 23 || (month === 2 && day === 29)) continue;
        const idx = (MONTH_START_DOY[month - 1] + day - 2) * 24 + hour;
        if (idx < 0 || idx >= HOURS) continue;
        ghi[idx] = Math.max(0, Math.round(row['G(h)']));
        dni[idx] = Math.max(0, Math.round(row['Gb(n)']));
        dhi[idx] = Math.max(0, Math.round(row['Gd(h)']));
        tAmb[idx] = Math.round(row.T2m * 10) / 10;
        ws[idx] = Math.round(row.WS10m * 10) / 10;
    }

    const missing = ghi.findIndex((v) => v === null);
    if (missing !== -1) {
        throw new WeatherError(`PVGIS data has a gap at hour ${missing}`);
    }

    const inputs = result.json.inputs || {};
    const loc = inputs.location || {};
    const meteo = inputs.meteo_data || {};

    return {
        source: {
            name: 'PVGIS',
            provider: 'European Commission, Joint Research Centre',
            radiationDb: meteo.radiation_db || null,
            meteoDb: meteo.meteo_db || null,
            yearMin: meteo.year_min || null,
            yearMax: meteo.year_max || null,
            monthsSelected: (result.json.outputs.months_selected || []).map((m) => ({ month: m.month, year: m.year }))
        },
        location: {
            lat,
            lon,
            elevation: loc.elevation != null ? loc.elevation : null
        },
        timeOffsetH: Number(loc.irradiance_time_offset) || 0,
        hours: HOURS,
        ghi, dni, dhi, tAmb, ws
    };
}

// Backup: recent years of hourly ERA5 data from Open-Meteo, condensed into a
// typical year. For each month, the year whose total sunlight and mean
// temperature are closest to the average is chosen, as PVGIS does.
async function openMeteoTmy(lat, lon) {
    const lastYear = new Date().getUTCFullYear() - 1;
    const firstYear = lastYear - OPEN_METEO_YEARS + 1;
    const params = new URLSearchParams({
        latitude: String(lat),
        longitude: String(lon),
        start_date: `${firstYear}-01-01`,
        end_date: `${lastYear}-12-31`,
        hourly: 'shortwave_radiation,direct_normal_irradiance,diffuse_radiation,temperature_2m,wind_speed_10m',
        wind_speed_unit: 'ms',
        timezone: 'GMT'
    });
    const result = await fetchJson(`${OPEN_METEO_BASE}?${params}`, OPEN_METEO_TIMEOUT_MS, 'Open-Meteo');
    const h = result.json && result.json.hourly;
    if (result.status !== 200 || !h || !Array.isArray(h.time)) {
        const reason = (result.json && result.json.reason) || `HTTP ${result.status}`;
        throw new WeatherError(`Open-Meteo returned ${reason}`);
    }

    // Row indices per year and month, in time order, without 29 February.
    const rowsOf = {};
    for (let r = 0; r < h.time.length; r++) {
        const t = String(h.time[r]);   // "2023-01-01T00:00"
        const month = Number(t.slice(5, 7));
        if (month === 2 && Number(t.slice(8, 10)) === 29) continue;
        const key = `${t.slice(0, 4)}-${month}`;
        (rowsOf[key] = rowsOf[key] || []).push(r);
    }

    const complete = (rows) => rows.every((r) =>
        h.shortwave_radiation[r] != null && h.direct_normal_irradiance[r] != null &&
        h.diffuse_radiation[r] != null && h.temperature_2m[r] != null && h.wind_speed_10m[r] != null);

    const ghi = [], dni = [], dhi = [], tAmb = [], ws = [];
    const monthsSelected = [];

    for (let month = 1; month <= 12; month++) {
        const usable = [];
        for (let year = firstYear; year <= lastYear; year++) {
            const rows = rowsOf[`${year}-${month}`] || [];
            if (rows.length === MONTH_DAYS[month - 1] * 24 && complete(rows)) {
                usable.push({
                    year,
                    rows,
                    sun: rows.reduce((a, r) => a + h.shortwave_radiation[r], 0),
                    temp: rows.reduce((a, r) => a + h.temperature_2m[r], 0) / rows.length
                });
            }
        }
        if (!usable.length) throw new WeatherError(`Open-Meteo has no complete data for month ${month}`);

        const meanSun = usable.reduce((a, c) => a + c.sun, 0) / usable.length;
        const meanTemp = usable.reduce((a, c) => a + c.temp, 0) / usable.length;
        // Sunlight counts most: 10 % off in sunlight weighs as much as 2 K off in temperature.
        const score = (c) => Math.abs(c.sun - meanSun) / (meanSun || 1) + Math.abs(c.temp - meanTemp) / 20;
        const best = usable.reduce((a, c) => (score(c) < score(a) ? c : a));
        monthsSelected.push({ month, year: best.year });

        for (const r of best.rows) {
            ghi.push(Math.max(0, Math.round(h.shortwave_radiation[r])));
            dni.push(Math.max(0, Math.round(h.direct_normal_irradiance[r])));
            dhi.push(Math.max(0, Math.round(h.diffuse_radiation[r])));
            tAmb.push(Math.round(h.temperature_2m[r] * 10) / 10);
            ws.push(Math.round(h.wind_speed_10m[r] * 10) / 10);
        }
    }

    if (ghi.length !== HOURS) {
        throw new WeatherError(`Expected ${HOURS} hourly rows from Open-Meteo, got ${ghi.length}`);
    }

    return {
        source: {
            name: 'Open-Meteo',
            provider: 'Open-Meteo.com, based on Copernicus ERA5 (CC BY 4.0)',
            backup: true,
            radiationDb: 'ERA5 reanalysis',
            meteoDb: 'ERA5 reanalysis',
            yearMin: firstYear,
            yearMax: lastYear,
            monthsSelected
        },
        location: {
            lat,
            lon,
            elevation: Number.isFinite(result.json.elevation) ? result.json.elevation : null
        },
        // Open-Meteo values are averages over the hour before each time stamp,
        // so the sun position is taken at the middle of that hour.
        timeOffsetH: -0.5,
        hours: HOURS,
        ghi, dni, dhi, tAmb, ws
    };
}

function toCell(value) {
    // one decimal; the string form keeps the redirect URL identical for everyone in the cell
    return (Math.round(value / BACKUP_CELL_DEG) * BACKUP_CELL_DEG).toFixed(1);
}

async function getTmy(lat, lon, path) {
    try {
        const weather = await pvgisTmy(lat, lon);
        return jsonResponse(200, weather, { 'Cache-Control': 'public, max-age=604800' });
    } catch (error) {
        // Send the browser to the shared URL of this location's 10 km cell.
        // The redirect itself is cached briefly so a failing PVGIS is not asked on every request.
        const target = `${path}?lat=${toCell(lat)}&lon=${toCell(lon)}&source=backup`;
        return {
            statusCode: 302,
            headers: {
                Location: target,
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'public, max-age=600'
            },
            body: ''
        };
    }
}

async function getBackupTmy(lat, lon) {
    const key = `${toCell(lat)},${toCell(lon)}`;
    const cacheHeaders = {
        'Cache-Control': `public, max-age=${BACKUP_CACHE_S}`,
        // shared by all of Netlify's edge locations, not just the one that fetched it
        'Netlify-CDN-Cache-Control': `public, s-maxage=${BACKUP_CACHE_S}, durable`
    };
    const kept = memo.get(key);
    if (kept && Date.now() - kept.at < BACKUP_CACHE_S * 1000) return jsonResponse(200, kept.weather, cacheHeaders);

    try {
        const weather = await openMeteoTmy(Number(toCell(lat)), Number(toCell(lon)));
        memo.set(key, { at: Date.now(), weather });
        if (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value);
        return jsonResponse(200, weather, cacheHeaders);
    } catch (error) {
        const backupProblem = error instanceof WeatherError ? error.message : `Could not reach Open-Meteo: ${error.message}`;
        return jsonResponse(502, { error: `PVGIS is unavailable, and the backup weather service failed too (${backupProblem})` });
    }
}

async function getHorizon(lat, lon) {
    const url = `${PVGIS_BASE}/printhorizon?lat=${lat}&lon=${lon}&outputformat=json`;
    const result = await fetchJson(url, PVGIS_TIMEOUT_MS, 'PVGIS');
    if (result.status !== 200 || !result.json || !result.json.outputs) {
        return jsonResponse(result.status === 200 || result.status < 400 ? 502 : result.status, { error: pvgisError(result) });
    }

    // PVGIS measures azimuth from south (east = -90); the simulator uses north = 0, clockwise.
    const profile = (result.json.outputs.horizon_profile || []).map((p) => ({
        azimuthDeg: ((Number(p.A) + 180) % 360 + 360) % 360,
        elevationDeg: Math.max(0, Number(p.H_hor) || 0)
    }));

    return jsonResponse(200, {
        source: { name: 'PVGIS', horizonDb: 'DEM-calculated' },
        location: { lat, lon },
        profile
    }, { 'Cache-Control': 'public, max-age=2592000' });
}

exports.handler = async (event) => {
    if (event.httpMethod === 'OPTIONS') return jsonResponse(200, {});
    if (event.httpMethod !== 'GET') return jsonResponse(405, { error: 'Method not allowed' });

    const q = event.queryStringParameters || {};
    const lat = parseCoordinate(q.lat, -90, 90);
    const lon = parseCoordinate(q.lon, -180, 180);
    if (lat === null || lon === null) {
        return jsonResponse(400, { error: 'Provide lat (-90..90) and lon (-180..180).' });
    }

    try {
        if (q.type === 'horizon') return await getHorizon(lat, lon);
        if (q.source === 'backup') return await getBackupTmy(lat, lon);
        return await getTmy(lat, lon, event.path || '/.netlify/functions/pvgis-tmy');
    } catch (error) {
        return jsonResponse(502, { error: `Could not reach PVGIS: ${error.message}` });
    }
};
