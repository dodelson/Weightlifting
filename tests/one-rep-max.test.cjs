const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const siteRoot = path.join(__dirname, '..');
const script = readFileSync(path.join(siteRoot, 'tracker.js'), 'utf8')
    .replace(/\n\s*loadData\(\);\s*$/, '');

function createPage(csv = '', { page = 'index.html', fetchImpl } = {}) {
    const html = readFileSync(path.join(siteRoot, page), 'utf8');
    const body = html.match(/<body\b[^>]*>/)[0];
    const dataset = Object.fromEntries([...body.matchAll(/data-([\w-]+)="([^"]*)"/g)]
        .map(match => [match[1].replace(/-([a-z])/g, (_, char) => char.toUpperCase()), match[2]]));
    const nodes = new Map([...html.matchAll(/id="([^"]+)"/g)]
        .map(match => [match[1], { textContent: '', style: {} }]));
    const plots = new Map();
    const requests = [];
    const context = vm.createContext({
        console,
        document: { body: { dataset }, getElementById: id => {
            assert.ok(nodes.has(id), `Missing chart element: ${id}`);
            return nodes.get(id);
        } },
        Plotly: {
            newPlot: (id, traces, layout) => plots.set(id, { traces, layout }),
            purge: id => plots.delete(id)
        },
        fetch: async (url, options) => {
            requests.push({ url, options });
            return fetchImpl ? fetchImpl(url, options) : { ok: true, text: async () => csv };
        }
    });
    vm.runInContext(script, context);
    return { context, plots, nodes, requests };
}

function workout(date, cells = {}) {
    return Object.assign(Array(19).fill(''), { 0: date }, cells);
}

function near(actual, expected) {
    assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);
}

test('Epley uses reps per set and leaves singles at their logged weight', () => {
    const { context } = createPage();
    near(context.estimateOneRepMax('5x130').oneRepMax, 151.66666666666666);
    near(context.estimateOneRepMax('3x5x130').oneRepMax, 151.66666666666666);
    assert.equal(context.estimateOneRepMax('3x1x170').oneRepMax, 170);
    assert.equal(context.estimateOneRepMax('175').oneRepMax, 175);
    near(context.estimateOneRepMax('5 X 167.5').oneRepMax, 195.41666666666669);
    near(context.estimateOneRepMax('10x100').oneRepMax, 133.33333333333331);
});

test('unknown loads, partial values, excessive reps and invalid quantities are omitted', () => {
    const { context } = createPage();
    for (const value of ['', '5x?', '5x130?', '4xbar', '2x8@7', '11x130',
        '0x130', '5x0', '-1x130', '1.5x130', '0x5x130', '1.5x5x130', 'Infinity']) {
        assert.equal(context.estimateOneRepMax(value), null, value);
    }
});

test('one best estimate per date includes continuation rows and is sorted by date', () => {
    const { context } = createPage();
    const rows = [
        workout('2/1/2026', { 1: '1x175' }),
        workout('1/1/2026', { 1: '5x130' }),
        workout('2/1/2026', { 1: '5x160', 18: 'Dickson PDF (continued)' }),
        workout('not a date', { 1: '5x500' }), null
    ];
    const result = context.extractOneRepMax(rows, 1, 5);
    assert.equal(result.dates.length, 2);
    assert.ok(result.dates[0] < result.dates[1]);
    near(result.oneRepMaxes[1], 186.66666666666669);
    assert.equal(result.customdata[1][1], 5);
    assert.equal(result.customdata[1][2], 160);
});

test('unknown bench set breaks do not discard other lifts on the same row', () => {
    const { context } = createPage();
    const rows = [workout('1/1/2026', {
        1: '9x160', 6: '5x200', 11: '5x130',
        17: 'Bench rep totals; set breaks unknown'
    })];
    assert.equal(context.extractOneRepMax(rows, 1, 5).dates.length, 0);
    near(context.extractOneRepMax(rows, 6, 10).oneRepMaxes[0], 233.33333333333334);
    near(context.extractOneRepMax(rows, 11, 15).oneRepMaxes[0], 151.66666666666666);
    assert.equal(context.extractOneRepMax([workout('1/1/2026', {
        11: '130', 18: 'Squat reps unspecified'
    })], 11, 15).dates.length, 0);
});

test('one or two CSV headers retain the first workout and all eight charts', async () => {
    for (const headers of [
        [['', 'Set 1']],
        [['Date', 'Bench', '', '', '', '', 'Deadlift', '', '', '', '', 'Squat'], ['', 'Set 1']]
    ]) {
        const row = workout('8/14/2020', { 1: '5x130', 6: '5x200', 11: '3x5x130' });
        const csv = [...headers, row].map(r => r.join(',')).join('\n');
        const { context, plots, nodes } = createPage(csv);
        await context.loadData();
        assert.equal(plots.size, 8);
        for (const lift of ['bench', 'deadlift', 'squat']) {
            const plot = plots.get(`plot-${lift}-1rm`);
            assert.equal(plot.traces[0].x.length, 1);
            assert.equal(plot.traces[0].x[0].getFullYear(), 2020);
            assert.equal(plot.layout.xaxis.title, 'Date');
            assert.equal(plot.layout.yaxis.title, 'Estimated 1RM (lb)');
        }
        near(plots.get('plot-bench-1rm').traces[0].y[0], 151.66666666666666);
        near(plots.get('plot-bench').traces.at(-1).y[0], 650);
        near(plots.get('plot-squat-volume').traces.at(-1).y[0], 1950);
        assert.equal(nodes.get('loading').style.display, 'none');
    }
});

test('an empty 1RM series clears a previous plot and shows a readable message', () => {
    const { context, plots, nodes } = createPage();
    plots.set('plot-bench-1rm', {});
    context.plotOneRepMax('plot-bench-1rm', { dates: [], oneRepMaxes: [], customdata: [] }, 'Bench');
    assert.equal(plots.has('plot-bench-1rm'), false);
    assert.match(nodes.get('plot-bench-1rm').textContent, /No bench sets/);
});

test('the trend preserves constant values and never changes observed points', () => {
    const { context } = createPage();
    const data = {
        dates: [new Date('1/1/2026'), new Date('1/10/2026'), new Date('1/20/2026')],
        oneRepMaxes: [150, 150, 150]
    };
    const original = JSON.stringify(data);
    const trend = context.smoothOneRepMax(data);
    assert.ok(trend.values.length > data.dates.length);
    trend.values.forEach(value => near(value, 150));
    assert.equal(trend.dates[0].getTime(), data.dates[0].getTime());
    assert.equal(trend.dates.at(-1).getTime(), data.dates.at(-1).getTime());
    assert.equal(JSON.stringify(data), original);
});

test('the trend damps a spike and weights elapsed days rather than workout count', () => {
    const { context } = createPage();
    const spike = context.smoothOneRepMax({
        dates: [new Date('1/1/2026'), new Date('1/2/2026'), new Date('1/3/2026')],
        oneRepMaxes: [100, 200, 100]
    });
    assert.ok(spike.values[1] > 100 && spike.values[1] < 150);
    assert.ok(spike.values.every(value => value >= 100 && value <= 200));
    const irregular = context.smoothOneRepMax({
        dates: [new Date('1/1/2026'), new Date('1/30/2026')],
        oneRepMaxes: [100, 200]
    });
    assert.ok(irregular.values[0] < 120);
    assert.ok(irregular.values.at(-1) > 180);
});

test('the trend breaks across training gaps and omits isolated observations', () => {
    const { context } = createPage();
    const trend = context.smoothOneRepMax({
        dates: ['1/1/2026', '1/2/2026', '5/1/2026', '5/2/2026', '9/1/2026'].map(date => new Date(date)),
        oneRepMaxes: [100, 110, 150, 160, 180]
    });
    assert.equal(trend.values.filter(value => value === null).length, 1);
    assert.equal(trend.dates.filter(date => date === null).length, 1);
    assert.equal(trend.dates.at(-1).getTime(), new Date('5/2/2026').getTime());
    for (const data of [
        { dates: [], oneRepMaxes: [] },
        { dates: [new Date('1/1/2026')], oneRepMaxes: [100] }
    ]) assert.equal(context.smoothOneRepMax(data).dates.length, 0);
});

test('all three 1RM charts overlay a separate trend on the original markers', async () => {
    const rows = ['1/1/2026', '1/10/2026', '1/20/2026'].map(date =>
        workout(date, { 1: '5x130', 6: '5x200', 11: '5x180' }));
    const csv = [['Date', 'Bench'], ...rows].map(row => row.join(',')).join('\n');
    const { context, plots } = createPage(csv);
    await context.loadData();
    for (const lift of ['bench', 'deadlift', 'squat']) {
        const { traces } = plots.get(`plot-${lift}-1rm`);
        assert.equal(traces.length, 2);
        assert.equal(traces[0].mode, 'markers');
        assert.equal(traces[0].x.length, 3);
        assert.equal(traces[1].mode, 'lines');
        assert.equal(traces[1].connectgaps, false);
        assert.ok(traces[1].x.length > traces[0].x.length);
    }
});

test('calendar parsing validates dates and preserves explicit future years', () => {
    const { context } = createPage();
    assert.equal(context.fixDate('1/2/2027').getFullYear(), 2027);
    assert.equal(context.fixDate('1/2/2029').getFullYear(), 2029);
    const iso = context.fixDate('2027-01-02');
    assert.equal(iso.getFullYear(), 2027);
    assert.equal(iso.getMonth(), 0);
    assert.equal(iso.getDate(), 2);
    assert.equal(context.fixDate('2/29/2028').getDate(), 29);
    for (const invalid of ['12/30', '2/30/2026', '2/29/2027', '13/1/2026', 'Date', '']) {
        assert.equal(context.fixDate(invalid), null, invalid);
    }
});

test('yearless workout dates inherit context and roll over into the new year', () => {
    const { context } = createPage();
    const rows = ['12/27/2026', '12/30', '1/2', '1/5', '2/6/2028', '2/29']
        .map(date => workout(date, { 1: '5x130' }));
    const original = JSON.stringify(rows);
    const normalized = context.normalizeWorkoutDates(rows);
    assert.equal(JSON.stringify(normalized.map(row => row[0])),
        JSON.stringify(['12/27/2026', '12/30/2026', '1/2/2027', '1/5/2027', '2/6/2028', '2/29/2028']));
    assert.equal(JSON.stringify(rows), original);
});

test('a leading yearless date uses following context, or the supplied fallback year', () => {
    const { context } = createPage();
    const normalized = context.normalizeWorkoutDates([
        ['Date', 'Bench'], workout('12/30'), workout('1/2/2027')
    ]);
    assert.equal(normalized[0][0], 'Date');
    assert.equal(normalized[1][0], '12/30/2026');
    const standalone = context.normalizeWorkoutDates([workout('12/30')], new Date('12/30/2026'));
    assert.equal(standalone[0][0], '12/30/2026');
});

test('an isolated imported year typo is corrected only with bracketing date context', () => {
    const { context } = createPage();
    const normalized = context.normalizeWorkoutDates([
        workout('11/14/2025'), workout('11/16/2028'), workout('11/18/2025'), workout('1/2/2029')
    ]);
    assert.equal(normalized[1][0], '11/16/2025');
    assert.equal(normalized[3][0], '1/2/2029');
    const outside = context.normalizeWorkoutDates([
        workout('11/14/2025'), workout('12/16/2028'), workout('11/18/2025')
    ]);
    assert.equal(outside[1][0], '12/16/2028');
});

test('a new month/day row appears at its correct date in every relevant chart', async () => {
    const rows = [
        ['Date', 'Bench'],
        workout('12/27/2026', { 1: '175', 6: '320', 11: '5x130' }),
        workout('12/30', { 1: '190', 2: '175', 3: '175', 4: '6x155', 5: '6x155',
            6: '325', 7: '3x275', 8: '3x275', 11: '5x135' })
    ];
    const { context, plots } = createPage(rows.map(row => row.join(',')).join('\n'));
    await context.loadData();
    for (const lift of ['bench', 'deadlift', 'squat']) {
        const trace = plots.get(`plot-${lift}-1rm`).traces[0];
        assert.equal(trace.x.at(-1).getFullYear(), 2026);
        assert.equal(trace.x.at(-1).getMonth(), 11);
        assert.equal(trace.x.at(-1).getDate(), 30);
        assert.equal(trace.customdata.at(-1)[0], '12/30/2026');
    }
    assert.equal(plots.get('plot-bench-1rm').traces[0].y.at(-1), 190);
    assert.equal(plots.get('plot-deadlift-1rm').traces[0].y.at(-1), 325);
    assert.match(plots.get('plot-bench').traces.at(-1).text.at(-1), /^12\/30\/2026/);
    assert.equal(plots.get('plot-deadlift').traces[0].x.at(-1).getFullYear(), 2026);
});

test('Recent replaces Joe in navigation and shares all eight Scott plots', async () => {
    const scottHtml = readFileSync(path.join(siteRoot, 'index.html'), 'utf8');
    const recentHtml = readFileSync(path.join(siteRoot, 'joe.html'), 'utf8');
    assert.match(scottHtml, /href="joe\.html">Recent<\/a>/);
    assert.match(recentHtml, /href="index\.html">Scott<\/a>/);
    assert.match(recentHtml, /class="current">Recent<\/span>/);
    assert.match(recentHtml, /90th percentile of daily best estimates over the past 60 days/);
    assert.match(scottHtml, /Gaussian smoothing \(15-day bandwidth\)/);
    for (const html of [scottHtml, recentHtml]) assert.match(html, /src="tracker\.js"/);
    const csv = [
        ['Date', 'Bench'], workout('6/23/2024', { 1: '5x130', 6: '5x200', 11: '5x180' })
    ].map(row => row.join(',')).join('\n');
    const scott = createPage(csv);
    const recent = createPage(csv, { page: 'joe.html' });
    await scott.context.loadData();
    await recent.context.loadData();
    assert.equal(recent.plots.size, 8);
    assert.deepEqual([...recent.plots.keys()], [...scott.plots.keys()]);
});

test('each page explicitly requests only its own named spreadsheet tab', async () => {
    const csv = ['Date,Bench', workout('6/23/2024', { 1: '5x130' }).join(',')].join('\n');
    for (const [page, sheet] of [['index.html', 'Scott'], ['joe.html', 'Recent']]) {
        const { context, requests } = createPage(csv, { page });
        await context.loadData();
        assert.equal(requests.length, 1);
        const url = new URL(requests[0].url);
        assert.equal(url.searchParams.get('sheet'), sheet);
        assert.equal(url.searchParams.get('headers'), '0');
        assert.equal(requests[0].options.cache, 'no-store');
    }
});

test('an unavailable Recent tab shows an error without falling back to Scott or Joe', async () => {
    const { context, requests, nodes, plots } = createPage('', {
        page: 'joe.html', fetchImpl: async () => ({ ok: false })
    });
    await context.loadData();
    assert.equal(requests.length, 1);
    assert.equal(new URL(requests[0].url).searchParams.get('sheet'), 'Recent');
    assert.equal(nodes.get('status').textContent, 'Error');
    assert.match(nodes.get('loading').textContent, /Failed to fetch Recent data/);
    assert.equal(plots.size, 0);
});

test('Recent uses a 60-day upper percentile while Scott retains Gaussian smoothing and identical raw points', async () => {
    const csv = [
        ['Date', 'Bench'],
        workout('1/1/2026', { 1: '5x100', 6: '5x100', 11: '5x100' }),
        workout('2/1/2026', { 1: '5x160', 6: '5x160', 11: '5x160' }),
        workout('3/1/2026', { 1: '5x100', 6: '5x100', 11: '5x100' })
    ].map(row => row.join(',')).join('\n');
    const scott = createPage(csv);
    const recent = createPage(csv, { page: 'joe.html' });
    await scott.context.loadData();
    await recent.context.loadData();
    for (const lift of ['bench', 'deadlift', 'squat']) {
        const normal = scott.plots.get(`plot-${lift}-1rm`).traces;
        const smooth = recent.plots.get(`plot-${lift}-1rm`).traces;
        assert.equal(normal.length, 2);
        assert.equal(smooth.length, 2);
        assert.equal(smooth[0].mode, 'markers');
        assert.equal(JSON.stringify(normal[0].y), JSON.stringify(smooth[0].y));
        const reference = recent.context.rollingUpperPercentile({ dates: smooth[0].x, oneRepMaxes: smooth[0].y }, 60);
        assert.equal(JSON.stringify(smooth[1].y), JSON.stringify(reference.values));
        assert.equal(JSON.stringify(smooth[1].customdata), JSON.stringify(reference.counts));
        assert.match(smooth[1].hovertemplate, /60-day 90th percentile/);
        assert.match(normal[1].hovertemplate, /Smoothed 1RM/);
        const gaussian = scott.context.smoothOneRepMax({ dates: normal[0].x, oneRepMaxes: normal[0].y }, 15);
        assert.equal(JSON.stringify(normal[1].y), JSON.stringify(gaussian.values));
        assert.equal(smooth[1].connectgaps, false);
    }
});

function percentileData(dates, values) {
    return { dates: dates.map(date => new Date(date)), oneRepMaxes: values };
}

test('the upper trend interpolates the 90th percentile and excludes days at the 60-day boundary', () => {
    const { context } = createPage();
    const trend = context.rollingUpperPercentile(percentileData(
        ['1/1/2026', '1/31/2026', '3/2/2026'], [300, 200, 100]
    ));
    near(trend.values[30], 290);
    assert.equal(trend.counts[30], 2);
    // March 2 is exactly 60 calendar days after January 1, so the 300 has expired.
    near(trend.values.at(-1), 190);
    assert.equal(trend.counts.at(-1), 2);
});

test('future workouts cannot change the percentile trend for earlier dates', () => {
    const { context } = createPage();
    const before = context.rollingUpperPercentile(percentileData(['1/1/2026', '1/10/2026'], [100, 150]));
    const after = context.rollingUpperPercentile(percentileData(['1/1/2026', '1/10/2026', '2/1/2026'], [100, 150, 500]));
    assert.equal(JSON.stringify(before.values), JSON.stringify(after.values.slice(0, before.values.length)));
    assert.equal(before.values[0], 100);
});

test('the percentile trend counts daily bests once and preserves the input observations', () => {
    const { context } = createPage();
    const data = percentileData(['1/2/2026', '1/1/2026', '1/1/2026'], [150, 100, 200]);
    const original = JSON.stringify(data);
    const trend = context.rollingUpperPercentile(data);
    assert.equal(trend.values[0], 200);
    assert.equal(trend.counts[0], 1);
    near(trend.values[1], 195);
    assert.equal(trend.counts[1], 2);
    assert.equal(JSON.stringify(data), original);
});

test('empty percentile windows produce gaps and single observations retain their value', () => {
    const { context } = createPage();
    assert.equal(context.rollingUpperPercentile({ dates: [], oneRepMaxes: [] }).dates.length, 0);
    const single = context.rollingUpperPercentile(percentileData(['1/1/2026'], [250]));
    assert.equal(single.values.length, 1);
    assert.equal(single.values[0], 250);
    const gap = context.rollingUpperPercentile(percentileData(['1/1/2026', '4/1/2026'], [250, 275]));
    assert.equal(gap.values[59], 250);
    assert.equal(gap.values[60], null);
    assert.equal(gap.counts[60], 0);
    assert.equal(gap.values.at(-1), 275);
    assert.equal(gap.counts.at(-1), 1);
});

test('the lookback uses calendar days across daylight saving changes', () => {
    const { context } = createPage();
    const trend = context.rollingUpperPercentile(percentileData(['2/1/2026', '4/2/2026'], [300, 100]));
    assert.equal(trend.dates.length, 61);
    assert.equal(trend.values.at(-1), 100);
    assert.equal(trend.counts.at(-1), 1);
});

module.exports = { createPage };
