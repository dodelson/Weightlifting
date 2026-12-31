const trackerSettings = {
    sheet: document.body.dataset.sheet || 'Scott',
    smoothingDays: Number(document.body.dataset.smoothingDays || 15),
    trend: document.body.dataset.trend || 'gaussian',
    windowDays: Number(document.body.dataset.windowDays || 60)
};

function parseSet(val) {
    const empty = { reps: 0, repsPerSet: 0, weight: 0 };
    if (!val) return empty;
    val = val.trim();
    if (!val) return empty;
    if (/[a-zA-Z]/.test(val.replace(/x/gi, ''))) return empty;

    const parts = val.split(/x/i);
    if (parts.length === 1) {
        const w = parseFloat(parts[0]);
        return isNaN(w) ? empty : { reps: 1, repsPerSet: 1, weight: w };
    } else if (parts.length === 2) {
        const a = parseFloat(parts[0]);
        const b = parseFloat(parts[1]);
        if (isNaN(a) || isNaN(b)) return empty;
        return { reps: a, repsPerSet: a, weight: b };
    } else if (parts.length === 3) {
        const sets = parseFloat(parts[0]);
        const repsPerSet = parseFloat(parts[1]);
        const w = parseFloat(parts[2]);
        if (isNaN(sets) || isNaN(repsPerSet) || isNaN(w)) return empty;
        return { reps: sets * repsPerSet, repsPerSet, weight: w };
    }
    return empty;
}

function parseCSV(text) {
    const rows = [];
    let current = '';
    let inQuotes = false;
    const lines = [];

    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '"') {
            if (inQuotes && text[i + 1] === '"') {
                current += '"';
                i++;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (ch === ',' && !inQuotes) {
            lines.push(current);
            current = '';
        } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
            lines.push(current);
            current = '';
            rows.push(lines.splice(0));
            if (ch === '\r' && text[i + 1] === '\n') i++;
        } else {
            current += ch;
        }
    }
    if (current || lines.length) {
        lines.push(current);
        rows.push(lines.splice(0));
    }
    return rows;
}

function fixDate(dateStr) {
    const text = (dateStr || '').trim();
    const slash = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
    const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!slash && !iso) return null;
    let year = Number(slash ? slash[3] : iso[1]);
    const month = Number(slash ? slash[1] : iso[2]);
    const day = Number(slash ? slash[2] : iso[3]);
    if (slash && slash[3].length === 2) year += year < 50 ? 2000 : 1900;
    const parsed = new Date(year, month - 1, day);
    if (parsed.getFullYear() !== year || parsed.getMonth() !== month - 1 || parsed.getDate() !== day) return null;
    return parsed;
}

function normalizeWorkoutDates(rows, fallbackDate = new Date()) {
    // A new row may say "12/30". Infer its year from dated rows, never
    // from the browser's default year of 2001 for month/day strings.
    const followingDates = [];
    let following = null;
    for (let i = rows.length - 1; i >= 0; i--) {
        const explicit = fixDate((rows[i]?.[0] || '').trim());
        if (explicit) following = explicit;
        followingDates[i] = following;
    }

    let previous = null;
    return rows.map((row, i) => {
        if (!row) return row;
        const text = (row[0] || '').trim();
        let date = fixDate(text);
        const next = followingDates[i + 1];
        // Preserve the old import's isolated bad-year correction only when
        // both neighboring dates bracket the corrected workout date.
        if (date && previous && next && previous.getFullYear() === next.getFullYear()
            && date.getFullYear() === previous.getFullYear() + 3) {
            const corrected = fixDate(`${date.getMonth() + 1}/${date.getDate()}/${previous.getFullYear()}`);
            if (corrected && corrected >= previous && corrected <= next) date = corrected;
        }
        const short = text.match(/^(\d{1,2})\/(\d{1,2})$/);
        if (!date && short) {
            const month = Number(short[1]);
            const reference = previous || followingDates[i] || fallbackDate;
            let year = reference.getFullYear();
            if (previous && reference.getMonth() + 1 - month > 6) year++;
            if (!previous && followingDates[i] && month - (reference.getMonth() + 1) > 6) year--;
            date = fixDate(`${month}/${Number(short[2])}/${year}`);
        }
        if (!date) return row;
        previous = date;
        const normalized = row.slice();
        normalized[0] = `${date.getMonth() + 1}/${date.getDate()}/${date.getFullYear()}`;
        return normalized;
    });
}

// Volume vs rep-weighted mean, colored by date.
function extractVolume(dataRows, colStart, colEnd) {
    const dates = [], volumes = [], means = [], hoverTexts = [], dateNums = [];
    for (const row of dataRows) {
        if (!row || row.length < 2) continue;
        const dateStr = (row[0] || '').trim();
        if (!dateStr) continue;

        let totalVolume = 0, totalReps = 0, hasData = false;
        for (let c = colStart; c <= colEnd && c < row.length; c++) {
            const parsed = parseSet(row[c]);
            if (parsed.reps > 0 && parsed.weight > 0) {
                totalVolume += parsed.reps * parsed.weight;
                totalReps += parsed.reps;
                hasData = true;
            }
        }
        if (!hasData) continue;

        const dateObj = fixDate(dateStr);
        if (!dateObj) continue;

        const meanWeight = totalVolume / totalReps;
        dates.push(dateStr);
        dateNums.push(dateObj.getTime());
        volumes.push(totalVolume);
        means.push(meanWeight);
        hoverTexts.push(`${dateStr}<br>Mean: ${meanWeight.toFixed(1)}<br>Volume: ${totalVolume}`);
    }
    return { dates, dateNums, volumes, means, hoverTexts };
}

// For deadlift/squat: date vs top weight, sized/colored by reps at top weight.
// mode='total': sum reps across all sets at top weight.
// mode='maxSet': max reps in any single set at top weight.
function extractTopWeight(dataRows, colStart, colEnd, mode) {
    const useMaxSet = mode === 'maxSet';
    const dates = [], topWeights = [], repsAtTop = [], hoverTexts = [];
    for (const row of dataRows) {
        if (!row || row.length < 2) continue;
        const dateStr = (row[0] || '').trim();
        if (!dateStr) continue;

        const dateObj = fixDate(dateStr);
        if (!dateObj) continue;

        const sets = [];
        let hasData = false;
        for (let c = colStart; c <= colEnd && c < row.length; c++) {
            const parsed = parseSet(row[c]);
            if (parsed.reps > 0 && parsed.weight > 0) {
                sets.push(parsed);
                hasData = true;
            }
        }
        if (!hasData) continue;

        let maxWeight = 0;
        for (const s of sets) {
            if (s.weight > maxWeight) maxWeight = s.weight;
        }
        let repsTop = 0;
        for (const s of sets) {
            if (s.weight !== maxWeight) continue;
            if (useMaxSet) {
                if (s.repsPerSet > repsTop) repsTop = s.repsPerSet;
            } else {
                repsTop += s.reps;
            }
        }

        const repsLabel = useMaxSet ? 'Reps (top set)' : 'Reps at top';
        dates.push(dateObj);
        topWeights.push(maxWeight);
        repsAtTop.push(repsTop);
        hoverTexts.push(`${dateStr}<br>Top: ${maxWeight}<br>${repsLabel}: ${repsTop}`);
    }
    return { dates, topWeights, repsAtTop, hoverTexts };
}

function estimateOneRepMax(value) {
    const parts = (value || '').trim().split(/x/i).map(part => part.trim());
    // Reject unknown loads and partial numbers instead of letting parseFloat guess.
    if (parts.length > 3 || !parts.every(part => /^\d+(?:\.\d+)?$/.test(part))) return null;
    if (parts.length === 3 && (!Number.isInteger(Number(parts[0])) || Number(parts[0]) < 1)) return null;

    const { repsPerSet, weight } = parseSet(value);
    if (!Number.isFinite(weight) || weight <= 0 || !Number.isInteger(repsPerSet) || repsPerSet < 1 || repsPerSet > 10) return null;

    const oneRepMax = repsPerSet === 1 ? weight : weight * (1 + repsPerSet / 30);
    if (!Number.isFinite(oneRepMax)) return null;
    return { oneRepMax, repsPerSet, weight };
}

function extractOneRepMax(dataRows, colStart, colEnd) {
    const bestByDate = new Map();
    for (const row of dataRows) {
        if (!row) continue;
        const dateStr = (row[0] || '').trim();
        if (!dateStr) continue;
        const date = fixDate(dateStr);
        if (!date) continue;
        // A total across unknown bench sets cannot identify reps in a single set.
        if (colStart === 1 && /bench.*set breaks unknown/i.test(row[17] || '')) continue;

        const dateKey = date.getTime();
        for (let c = colStart; c <= colEnd && c < row.length; c++) {
            const value = row[c] || '';
            if (colStart === 11 && !/x/i.test(value) && /Squat reps unspecified|Back Squat: Source abbreviation\/omission/i.test(row[18] || '')) continue;
            const estimate = estimateOneRepMax(value);
            if (!estimate) continue;
            const previous = bestByDate.get(dateKey);
            if (!previous || estimate.oneRepMax > previous.oneRepMax) {
                bestByDate.set(dateKey, { date, dateStr, ...estimate });
            }
        }
    }

    // Continued rows and multiple workouts on one date share one best estimate.
    const sessions = [...bestByDate.values()].sort((a, b) => a.date - b.date);
    return {
        dates: sessions.map(session => session.date),
        oneRepMaxes: sessions.map(session => session.oneRepMax),
        customdata: sessions.map(session => [session.dateStr, session.repsPerSet, session.weight])
    };
}

function smoothOneRepMax(data, bandwidthDays = 15) {
    const day = 24 * 60 * 60 * 1000;
    const bandwidth = bandwidthDays * day;
    const samples = data.dates.map((date, i) => ({ time: date.getTime(), value: data.oneRepMaxes[i] }))
        .filter(sample => Number.isFinite(sample.time) && Number.isFinite(sample.value))
        .sort((a, b) => a.time - b.time);
    const dates = [], values = [];
    const segments = [];
    for (const sample of samples) {
        const segment = segments[segments.length - 1];
        if (!segment || sample.time - segment[segment.length - 1].time > 60 * day) {
            segments.push([sample]);
        } else {
            segment.push(sample);
        }
    }

    for (const segment of segments) {
        if (segment.length < 2) continue;
        if (dates.length) { dates.push(null); values.push(null); }
        const first = segment[0].time, last = segment[segment.length - 1].time;
        // Evaluate daily, within observed dates only. Gaussian weights use elapsed
        // time (not workout count), with the selected bandwidth and a 3-sigma cutoff.
        const appendEstimate = time => {
            let weightedSum = 0, totalWeight = 0;
            for (const sample of segment) {
                const distance = (sample.time - time) / bandwidth;
                if (Math.abs(distance) > 3) continue;
                const weight = Math.exp(-0.5 * distance * distance);
                weightedSum += weight * sample.value;
                totalWeight += weight;
            }
            dates.push(new Date(time));
            values.push(totalWeight ? weightedSum / totalWeight : null);
        };
        for (let time = first; time < last; time += day) appendEstimate(time);
        appendEstimate(last);
    }
    return { dates, values };
}

function rollingUpperPercentile(data, windowDays = 60) {
    const dayMs = 24 * 60 * 60 * 1000;
    const dailyBest = new Map();
    for (let i = 0; i < data.dates.length; i++) {
        const date = data.dates[i], value = data.oneRepMaxes[i];
        if (!Number.isFinite(date?.getTime()) || !Number.isFinite(value) || value <= 0) continue;
        // Calendar-day indices keep the lookback consistent across daylight saving.
        const day = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / dayMs;
        if (!dailyBest.has(day) || value > dailyBest.get(day)) dailyBest.set(day, value);
    }
    const samples = [...dailyBest].map(([day, value]) => ({ day, value })).sort((a, b) => a.day - b.day);
    const dates = [], values = [], counts = [];
    if (!samples.length) return { dates, values, counts };

    let left = 0, right = 0;
    for (let day = samples[0].day; day <= samples[samples.length - 1].day; day++) {
        // Trailing interval (day - windowDays, day]: future workouts never affect history.
        while (right < samples.length && samples[right].day <= day) right++;
        while (left < right && samples[left].day <= day - windowDays) left++;
        const window = samples.slice(left, right).map(sample => sample.value).sort((a, b) => a - b);
        const utc = new Date(day * dayMs);
        dates.push(new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate()));
        counts.push(window.length);
        if (!window.length) {
            values.push(null);
        } else {
            // Linearly interpolate the 90th percentile at index 0.9 * (n - 1).
            const index = 0.9 * (window.length - 1), lower = Math.floor(index);
            values.push(window[lower] + (window[Math.ceil(index)] - window[lower]) * (index - lower));
        }
    }
    return { dates, values, counts };
}

function makeColorbar(dateNums) {
    const valid = dateNums.filter(d => d > 0);
    const mn = Math.min(...valid), mx = Math.max(...valid);
    const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const tickvals = [], ticktext = [];
    for (let i = 0; i <= 4; i++) {
        const t = mn + (mx - mn) * i / 4;
        tickvals.push(t);
        const d = new Date(t);
        ticktext.push(`${months[d.getMonth()]} ${d.getFullYear()}`);
    }
    return { title: 'Date', tickvals, ticktext };
}

function plotVolume(divId, data, title, xRange, yRange) {
    if (data.means.length === 0) {
        Plotly.purge(divId);
        document.getElementById(divId).textContent = `No ${title.toLowerCase()} sessions recorded.`;
        return;
    }
    document.getElementById(divId).textContent = '';

    const trace = {
        x: data.means,
        y: data.volumes,
        mode: 'markers',
        type: 'scatter',
        marker: {
            size: 12,
            color: data.dateNums,
            colorscale: [
                [0, '#d73027'],
                [0.25, '#fc8d59'],
                [0.5, '#fee08b'],
                [0.75, '#91bfdb'],
                [1, '#4575b4']
            ],
            colorbar: makeColorbar(data.dateNums),
            line: { width: 1, color: '#666' }
        },
        text: data.hoverTexts,
        hoverinfo: 'text',
        showlegend: false
    };

    const refLine = {
        x: [130, 175],
        y: [130 * 15, 175 * 15],
        mode: 'lines',
        type: 'scatter',
        line: { dash: 'dash', color: 'rgba(0,0,0,0.2)', width: 1.5 },
        hoverinfo: 'skip',
        showlegend: false
    };

    const layout = {
        title: { text: title, font: { color: '#333', size: 20 } },
        xaxis: { title: 'Mean', range: xRange, gridcolor: '#e0e0e0' },
        yaxis: { title: 'Volume', range: yRange, gridcolor: '#e0e0e0' },
        showlegend: false,
        paper_bgcolor: '#ffffff',
        plot_bgcolor: '#ffffff',
        margin: { t: 50, b: 50, l: 60, r: 20 }
    };

    const traces = xRange ? [refLine, trace] : [trace];
    Plotly.newPlot(divId, traces, layout, { responsive: true, displayModeBar: false });
}

function plotTopWeight(divId, data, title, satReps) {
    // Size dots by reps at top weight, color by reps too
    // satReps caps the scale so anything >= satReps gets max size/color
    const capReps = satReps || Math.max(...data.repsAtTop);
    const sizes = data.repsAtTop.map(r => 6 + (Math.min(r, capReps) / capReps) * 24);

    const trace = {
        x: data.dates,
        y: data.topWeights,
        mode: 'markers',
        type: 'scatter',
        marker: {
            size: sizes,
            color: data.repsAtTop.map(r => Math.min(r, capReps)),
            cmin: 0,
            cmax: capReps,
            colorscale: [
                [0, '#fee08b'],
                [0.5, '#fc8d59'],
                [1, '#d73027']
            ],
            colorbar: { title: 'Reps at top' },
            line: { width: 1, color: '#666' }
        },
        text: data.hoverTexts,
        hoverinfo: 'text',
        showlegend: false
    };

    const layout = {
        title: { text: title, font: { color: '#333', size: 20 } },
        xaxis: { title: 'Date', gridcolor: '#e0e0e0', type: 'date' },
        yaxis: { title: 'Top Weight', gridcolor: '#e0e0e0' },
        showlegend: false,
        paper_bgcolor: '#ffffff',
        plot_bgcolor: '#ffffff',
        margin: { t: 50, b: 50, l: 60, r: 20 }
    };

    Plotly.newPlot(divId, [trace], layout, { responsive: true, displayModeBar: false });
}

function plotOneRepMax(divId, data, title) {
    if (data.oneRepMaxes.length === 0) {
        Plotly.purge(divId);
        document.getElementById(divId).textContent = `No ${title.toLowerCase()} sets with known reps and weight.`;
        return;
    }
    document.getElementById(divId).textContent = '';

    const trace = {
        x: data.dates,
        y: data.oneRepMaxes,
        customdata: data.customdata,
        mode: 'markers',
        type: 'scatter',
        marker: { color: '#4575b4', size: 8 },
        hovertemplate: '%{customdata[0]}<br>Estimated 1RM: %{y:.1f} lb<br>Set: %{customdata[1]} reps &times; %{customdata[2]} lb<extra></extra>',
        showlegend: false
    };
    const upperPercentile = trackerSettings.trend === 'upper-percentile';
    const trend = upperPercentile
        ? rollingUpperPercentile(data, trackerSettings.windowDays)
        : smoothOneRepMax(data, trackerSettings.smoothingDays);
    const traces = [trace];
    if (trend.dates.length) {
        const trendTrace = {
            x: trend.dates,
            y: trend.values,
            mode: 'lines',
            type: 'scatter',
            line: { color: '#d95f02', width: 3 },
            connectgaps: false,
            hovertemplate: '%{x|%b %d, %Y}<br>Smoothed 1RM: %{y:.1f} lb<extra>Trend</extra>',
            showlegend: false
        };
        if (upperPercentile) {
            trendTrace.customdata = trend.counts;
            trendTrace.hovertemplate = `%{x|%b %d, %Y}<br>${trackerSettings.windowDays}-day 90th percentile: %{y:.1f} lb<br>Workout days: %{customdata}<extra>Upper trend</extra>`;
        }
        traces.push(trendTrace);
    }
    const layout = {
        title: { text: `${title} (estimated 1RM)`, font: { color: '#333', size: 20 } },
        xaxis: { title: 'Date', gridcolor: '#e0e0e0', type: 'date' },
        yaxis: { title: 'Estimated 1RM (lb)', gridcolor: '#e0e0e0' },
        showlegend: false,
        paper_bgcolor: '#ffffff',
        plot_bgcolor: '#ffffff',
        margin: { t: 50, b: 50, l: 60, r: 20 }
    };
    Plotly.newPlot(divId, traces, layout, { responsive: true, displayModeBar: false });
}

async function loadData() {
    document.getElementById('loading').style.display = 'block';
    document.getElementById('status').textContent = 'Loading...';

    const url = 'https://docs.google.com/spreadsheets/d/1SlEJF74TRMOfuJFkaV0DX6n5SLbGs2PDiyeAyC_2hEQ/gviz/tq?tqx=out:csv&headers=0&sheet=' + encodeURIComponent(trackerSettings.sheet);
    let text = null;
    try {
        const resp = await fetch(url, { redirect: 'follow', cache: 'no-store' });
        if (resp.ok) {
            text = await resp.text();
        }
    } catch (e) {
        console.warn('Fetch failed for', url, e);
    }

    if (!text) {
        document.getElementById('loading').textContent = `Failed to fetch ${trackerSettings.sheet} data. Try refreshing.`;
        document.getElementById('status').textContent = 'Error';
        return;
    }

    const rows = parseCSV(text);
    // CSV endpoints can return one or two header rows; keep every dated workout.
    const dataRows = normalizeWorkoutDates(rows).filter(row => row && row.length > 1 && fixDate((row[0] || '').trim()));

    const bench = extractVolume(dataRows, 1, 5);
    const benchTop = extractTopWeight(dataRows, 1, 5, 'maxSet');
    const deadlift = extractTopWeight(dataRows, 6, 10, 'total');
    const squat = extractTopWeight(dataRows, 11, 15, 'maxSet');
    const squatVolume = extractVolume(dataRows, 11, 15);
    const benchOneRepMax = extractOneRepMax(dataRows, 1, 5);
    const deadliftOneRepMax = extractOneRepMax(dataRows, 6, 10);
    const squatOneRepMax = extractOneRepMax(dataRows, 11, 15);

    document.getElementById('loading').style.display = 'none';

    plotVolume('plot-bench', bench, 'Bench', [130, 175], [1300, 4500]);
    plotTopWeight('plot-bench-top', benchTop, 'Bench (top set)', 5);
    plotOneRepMax('plot-bench-1rm', benchOneRepMax, 'Bench');
    plotTopWeight('plot-deadlift', deadlift, 'Deadlift', 5);
    plotOneRepMax('plot-deadlift-1rm', deadliftOneRepMax, 'Deadlift');
    plotVolume('plot-squat-volume', squatVolume, 'Squat (mean vs volume)');
    plotTopWeight('plot-squat', squat, 'Squat', 7);
    plotOneRepMax('plot-squat-1rm', squatOneRepMax, 'Squat');

    const now = new Date();
    document.getElementById('status').textContent =
        `Last updated: ${now.toLocaleString()}`;
}

loadData();
