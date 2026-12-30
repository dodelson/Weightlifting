const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const script = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)]
    .map(match => match[1]).find(source => source.includes('function parseSet'))
    .replace(/\n\s*loadData\(\);\s*$/, '');

function createPage(csv = '') {
    const nodes = new Map([...html.matchAll(/id="([^"]+)"/g)]
        .map(match => [match[1], { textContent: '', style: {} }]));
    const plots = new Map();
    const context = vm.createContext({
        console,
        document: { getElementById: id => {
            assert.ok(nodes.has(id), `Missing chart element: ${id}`);
            return nodes.get(id);
        } },
        Plotly: {
            newPlot: (id, traces, layout) => plots.set(id, { traces, layout }),
            purge: id => plots.delete(id)
        },
        fetch: async () => ({ ok: true, text: async () => csv })
    });
    vm.runInContext(script, context);
    return { context, plots, nodes };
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

module.exports = { createPage };
