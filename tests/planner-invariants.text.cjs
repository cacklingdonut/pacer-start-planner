'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, test } = require('node:test');
const vm = require('node:vm');

const plannerPaths = {
  half: path.join(__dirname, '..', 'index.html'),
  marathon: path.join(__dirname, '..', 'full-marathon.html'),
};
const simulatedRunners = [];
const simulatedRunnersPath = path.join(__dirname, '..', 'simulated_runners.csv');
const simulatedRunnerColumns = [
  'Race', 'Corral', 'target', 'pace band',
  'pace 1', 'dist1', 'with_pacer1',
  'pace2', 'dist2', 'with_pacer2',
  'pace3', 'dist3', 'with_pacer3',
  'paced %', 'chip finish', 'clock finish',
];

function loadPlanner(plannerPath) {
  const html = fs.readFileSync(plannerPath, 'utf8');
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((match) => match[1])
    .filter((source) => source.includes('function solveMax') ||
      source.includes('function solveBestPlan'));

  assert.ok(scripts.some((source) => source.includes('function solveMax')),
    'could not find the simplex solver script');
  assert.ok(scripts.some((source) => source.includes('function solveBestPlan')),
    'could not find the planner script');

  const context = vm.createContext({});
  for (const source of scripts) {
    vm.runInContext(source, context, { filename: plannerPath });
  }
  return context;
}

function loadRaceDayPage(pagePath = path.join(__dirname, '..', 'race-day.html'), inputDefaults = {}) {
  const html = fs.readFileSync(pagePath, 'utf8');
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((match) => match[1]);
  const solverScripts = scripts.filter((source) =>
    source.includes('function solveMax') || source.includes('function solveBestPlan'));
  const uiScript = scripts.find((source) => source.includes('Pacer Relay Planner — UI layer'));
  assert.ok(solverScripts.some((source) => source.includes('function solveMax')),
    'could not find the race-day simplex solver script');
  assert.ok(solverScripts.some((source) => source.includes('function solveBestPlan')),
    'could not find the race-day planner solver script');
  assert.ok(uiScript, 'could not find the race-day planner script');

  const elements = new Map();
  const getElement = (id) => {
    if (!elements.has(id)) {
      const tbody = { innerHTML: '' };
      elements.set(id, {
        value: '',
        innerHTML: '',
        textContent: '',
        className: '',
        listeners: {},
        addEventListener(event, listener) {
          this.listeners[event] = listener;
        },
        querySelector(selector) {
          assert.equal(selector, 'tbody');
          return tbody;
        },
      });
    }
    return elements.get(id);
  };
  const context = vm.createContext({
    document: { getElementById: getElement },
    setTimeout(callback) {
      callback();
      return 1;
    },
    clearTimeout() {},
  });
  for (const [id, value] of Object.entries({
    goal: '2:50',
    corral: 'F',
    band: '1',
    'fixed-start': '',
    smax: '5:58',
    dist: '13.1094',
    'race-day-goal': '2:50',
    'race-day-corral': 'F',
    'race-day-band': '1:00',
    ...inputDefaults,
  })) {
    getElement(id).value = value;
  }
  for (const script of solverScripts) vm.runInContext(script, context);
  vm.runInContext(uiScript, context);
  return elements;
}

function assertPlanInvariants(plan, input) {
  const tolerance = 1e-5;

  const { D, T, cstart, smax, band } = input;
  const pmin = T / D - band;
  const pmax = T / D + band;

  assert.ok(plan.s >= cstart - tolerance, 'start is before the allowed window');
  assert.ok(plan.s <= smax + tolerance, 'start is after the allowed window');
  assert.ok(Math.abs(plan.f - plan.s - T) <= tolerance,
    'chip time does not match the exact goal');

  let distance = 0;
  let time = plan.s;
  let pacedMinutes = 0;

  for (const segment of plan.segs) {
    assert.ok(Math.abs(segment.from - distance) <= tolerance,
      'segments have a gap, overlap, or are out of order');
    assert.ok(Math.abs(segment.tFrom - time) <= tolerance,
      'segments have a time discontinuity');
    assert.ok(segment.to >= segment.from - tolerance,
      'segment distance is negative');

    const segmentDistance = segment.to - segment.from;
    const segmentTime = segment.tTo - segment.tFrom;

    if (segment.type === 'solo') {
      if (segmentDistance > tolerance) {
        const pace = segmentTime / segmentDistance;
        assert.ok(pace >= pmin - tolerance && pace <= pmax + tolerance,
          `solo pace ${pace} is outside [${pmin}, ${pmax}]`);
      } else {
        assert.ok(Math.abs(segmentTime) <= tolerance,
          'zero-distance solo segment has nonzero duration');
      }
    } else {
      const { pacer } = segment;
      assert.ok(Math.abs(segment.tFrom - (pacer.start + pacer.pace * segment.from)) <= tolerance,
        'paced segment start is not on the pacer line');
      assert.ok(Math.abs(segment.tTo - (pacer.start + pacer.pace * segment.to)) <= tolerance,
        'paced segment finish is not on the pacer line');
      pacedMinutes += segmentTime;
    }

    distance = segment.to;
    time = segment.tTo;
  }

  assert.ok(Math.abs(distance - D) <= tolerance, 'plan does not cover the course');
  assert.ok(Math.abs(time - plan.f) <= tolerance, 'segments do not end at the plan finish');
  assert.ok(Math.abs(pacedMinutes - plan.paced) <= tolerance,
    'reported paced time does not match the segments');
}

function assertPlanOrNoRideablePacer(result, input, planner) {
  if (result.best) {
    assertPlanInvariants(result.best.plan, input);
    return result.best.plan;
  }

  const reachability = planner.groupReachability(input);
  assert.ok(
    [...reachability.values()].every(({ rideable }) => !rideable),
    'planner returned no plan despite a rideable pacer'
  );

  const soloPlan = planner.createSoloPlan(input.D, input.cstart, input.T);
  assertPlanInvariants(soloPlan, input);
  assert.equal(soloPlan.paced, 0, 'solo fallback unexpectedly includes pacer time');
  assert.ok(soloPlan.segs.every(({ type }) => type === 'solo'),
    'solo fallback includes a paced segment');
  return soloPlan;
}

function describePlan(plan, distance) {
  const pacedSegments = plan.segs.filter(
    (segment) => segment.type === 'paced' && segment.to > segment.from
  );
  const pacers = [...new Set(pacedSegments.map(({ pacer }) => pacer.label))];
  if (pacers.length === 0) {
    return 'plan was solo (0.0% of race distance with pacers)';
  }

  const pacedDistance = pacedSegments.reduce(
    (total, segment) => total + segment.to - segment.from,
    0
  );
  const pacedPercent = pacedDistance / distance * 100;
  return `plan was with pacer${pacers.length > 1 ? 's' : ''} ` +
    `${pacers.join(', ')} for ${pacedPercent.toFixed(1)}% of race distance`;
}

function formatChipTime(minutes) {
  const totalSeconds = Math.round(minutes * 60);
  const hours = Math.floor(totalSeconds / 3600);
  const remainingMinutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const formattedMinutes = String(remainingMinutes).padStart(2, '0');
  return seconds === 0
    ? `${hours}:${formattedMinutes}`
    : `${hours}:${formattedMinutes}:${String(seconds).padStart(2, '0')}`;
}

function formatAveragePace(minutesPerMile) {
  const totalSeconds = Math.round(minutesPerMile * 60);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function formatPace(minutesPerMile) {
  return `${formatAveragePace(minutesPerMile)}/mi`;
}

function formatClockTime(minutesAfterStart, raceStartMinutes) {
  const totalSeconds = Math.round((minutesAfterStart + raceStartMinutes) * 60);
  const secondsInDay = 24 * 60 * 60;
  const normalizedSeconds = ((totalSeconds % secondsInDay) + secondsInDay) % secondsInDay;
  const hour24 = Math.floor(normalizedSeconds / 3600);
  const minutes = Math.floor((normalizedSeconds % 3600) / 60);
  const seconds = normalizedSeconds % 60;
  const hour12 = hour24 % 12 || 12;
  return `${hour12}:${String(minutes).padStart(2, '0')}:` +
    `${String(seconds).padStart(2, '0')} ${hour24 < 12 ? 'AM' : 'PM'}`;
}

function makeSimulatedRunnerRow(race, corral, goalTime, band, plan) {
  const paceSegments = plan.segs
    .filter((segment) => segment.to - segment.from > 1e-6)
    .map((segment) => ({
      pace: segment.type === 'paced'
        ? segment.pacer.pace
        : (segment.tTo - segment.tFrom) / (segment.to - segment.from),
      distance: segment.to - segment.from,
      withPacer: segment.type === 'paced',
    }));
  assert.ok(paceSegments.length <= 3,
    `plan has ${paceSegments.length} pace segments; export supports at most three`);
  const raceStartMinutes = race.name === 'marathon' ? 4 * 60 + 30 : 5 * 60;
  const paceColumns = [];

  for (let index = 0; index < 3; index++) {
    const segment = paceSegments[index];
    paceColumns.push(
      segment ? formatPace(segment.pace) : 'XX',
      segment ? segment.distance.toFixed(3) : 'XX',
      segment ? (segment.withPacer ? 'True' : 'False') : 'False'
    );
  }

  const pacedDistance = paceSegments.reduce(
    (total, segment) => total + (segment.withPacer ? segment.distance : 0),
    0
  );

  return [
    race.name === 'half marathon' ? 'half' : 'marathon',
    corral,
    formatChipTime(goalTime),
    band * 60,
    ...paceColumns,
    `${(pacedDistance / race.D * 100).toFixed(1)}%`,
    formatChipTime(plan.chip),
    formatClockTime(plan.f, raceStartMinutes),
  ];
}

function toCsvRow(values) {
  return values.map((value) => {
    const text = String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }).join(',');
}

after(() => {
  const csv = [
    toCsvRow(simulatedRunnerColumns),
    ...simulatedRunners.map(toCsvRow),
  ].join('\r\n') + '\r\n';
  fs.writeFileSync(simulatedRunnersPath, `\uFEFF${csv}`, 'utf8');
});

test('paced tags describe difference from average pace', () => {
  const planner = loadPlanner(plannerPaths.half);
  assert.equal(planner.fmtPaceDifference(10, 10),
    'paced - right at overall goal pace');
  assert.equal(planner.fmtPaceDifference(9.75, 10),
    'paced - 0:15 faster than overall goal pace');
  assert.equal(planner.fmtPaceDifference(10.25, 10),
    'paced - 0:15 slower than overall goal pace');
});

test('race-day recommendation uses the entered pace band', () => {
  const elements = loadRaceDayPage();
  elements.get('race-day-goal').value = '2:30';
  elements.get('race-day-corral').value = 'F';
  elements.get('race-day-band').value = '1.5';
  elements.get('race-day-band').listeners.input();

  assert.match(elements.get('race-day-reminder').textContent,
    /^After running on your own at \d+:\d\d\/mi, expect to catch the 2:40 pacers/);
  assert.match(elements.get('race-day-reminder').textContent, /mile 5\.30/);
});

test('full-marathon race-day reminder includes the initial solo pace', () => {
  const elements = loadRaceDayPage(
    path.join(__dirname, '..', 'full-marathon-race-day.html'),
    {
      goal: '5:00',
      corral: 'F',
      smax: '5:24',
      dist: '26.2188',
      'race-day-goal': '5:00',
      'race-day-corral': 'F',
      'race-day-band': '1:00',
    }
  );
  elements.get('race-day-band').listeners.input();

  assert.match(elements.get('race-day-reminder').textContent,
    /^After running on your own at 10:27\/mi, expect to catch the 5:15 pacers from D group around mile 11\.77/);
});

test('full-marathon race-day recommendation uses the entered pace band', () => {
  const elements = loadRaceDayPage(
    path.join(__dirname, '..', 'full-marathon-race-day.html'),
    {
      goal: '5:40',
      corral: 'G',
      smax: '5:24',
      dist: '26.2188',
      'race-day-goal': '5:40',
      'race-day-corral': 'G',
      'race-day-band': '1.5',
    }
  );
  const paceBandInput = elements.get('race-day-band');
  paceBandInput.value = '1:00';
  paceBandInput.listeners.input();
  const narrowBandReminder = elements.get('race-day-reminder').textContent;
  paceBandInput.value = '1.5';
  paceBandInput.listeners.input();

  assert.ok(elements.get('race-day-reminder'),
    elements.get('race-day-result').textContent);
  assert.notEqual(elements.get('race-day-reminder').textContent, narrowBandReminder);
  assert.match(elements.get('race-day-reminder').textContent, /pacers/);
});

const races = [
  {
    name: 'half marathon',
    plannerPath: plannerPaths.half,
    D: 13.1094,
    latestStart: 58,
    goalTimeRange: { start: 90, end: 210, step: 5 },
    corrals: { A: 0, B: 3, C: 9, D: 15, E: 25, F: 37, G: 49 },
    pacers: [
      { chip: 90, corral: 'A', start: 0 },
      { chip: 105, corral: 'A', start: 1.5 },
      { chip: 120, corral: 'B', start: 3 },
      { chip: 135, corral: 'C', start: 9 },
      { chip: 150, corral: 'D', start: 15 },
      { chip: 160, corral: 'E', start: 25 },
      { chip: 170, corral: 'F', start: 37 },
      { chip: 180, corral: 'F', start: 43 },
      { chip: 190, corral: 'G', start: 49 },
      { chip: 200, corral: 'G', start: 52 },
      { chip: 210, corral: 'G', start: 55 },
    ],
  },
  {
    name: 'marathon',
    plannerPath: plannerPaths.marathon,
    D: 26.2188,
    latestStart: 54,
    goalTimeRange: { start: 210, end: 420, step: 10 },
    corrals: { A: 0, B: 3, C: 9, D: 15, E: 27, F: 39, G: 48 },
    pacers: [
      { chip: 210, corral: 'A', start: 0 },
      { chip: 225, corral: 'A', start: 1.5 },
      { chip: 240, corral: 'B', start: 3 },
      { chip: 255, corral: 'B', start: 5.5 },
      { chip: 270, corral: 'C', start: 9 },
      { chip: 285, corral: 'C', start: 11.5 },
      { chip: 300, corral: 'D', start: 15 },
      { chip: 315, corral: 'D', start: 20.5 },
      { chip: 330, corral: 'E', start: 27 },
      { chip: 345, corral: 'E', start: 31.5 },
      { chip: 360, corral: 'F', start: 39 },
      { chip: 375, corral: 'F', start: 43 },
      { chip: 390, corral: 'G', start: 48 },
      { chip: 405, corral: 'G', start: 50 },
      { chip: 420, corral: 'G', start: 52 },
    ],
  },
];

for (const race of races) {
  const planner = loadPlanner(race.plannerPath);
  test(`${race.name} pace-band input formats`, () => {
    assert.equal(planner.parsePaceBand('1.1'), 1.1);
    assert.equal(planner.parsePaceBand('1:06'), 1.1);
    assert.equal(planner.parsePaceBand('0:30'), 0.5);
    assert.equal(planner.parsePaceBand('1:60'), null);
    assert.equal(planner.parsePaceBand('invalid'), null);
  });
}

const band = 1.0;

for (const race of races) {
  const planner = loadPlanner(race.plannerPath);
  const pacers = race.pacers.map(({ chip, corral, start }) => ({
    label: `${formatChipTime(chip)} (${corral})`,
    pace: chip / race.D,
    start,
  }));

  for (const [corral, cstart] of Object.entries(race.corrals)) {
    for (let goalTime = race.goalTimeRange.start;
      goalTime <= race.goalTimeRange.end;
      goalTime += race.goalTimeRange.step) {
      const averagePace = goalTime / race.D;
      const input = {
        pacers,
        D: race.D,
        cstart,
        smax: race.latestStart,
        T: goalTime,
        band,
        exact: true,
      };

      test(
        `${race.name}, corral ${corral}, ${formatChipTime(goalTime)} goal ` +
          `(${formatAveragePace(averagePace)}/mi average)`,
        (t) => {
          const result = planner.solveBestPlan(input);
          const plan = assertPlanOrNoRideablePacer(result, input, planner);
          simulatedRunners.push(makeSimulatedRunnerRow(race, corral, goalTime, band, plan));
          t.diagnostic(describePlan(plan, input.D));
        }
      );
    }
  }
}
