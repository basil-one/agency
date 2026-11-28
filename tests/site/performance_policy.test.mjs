import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assessPerformance,
  finalizePerformanceAssessment,
  analyticsBlockPatterns,
  lcpDeteriorationPolicy,
  median,
  performanceBudgets,
  performanceMeasurementContexts,
  resolveMeasurementContext,
  selectMeasurementProfiles
} from '../../scripts/site/performance_policy.mjs';

function result(route = '/', formFactor = 'mobile', values = {}) {
  return {
    route,
    formFactor,
    values: {
      'largest-contentful-paint': 1_000,
      'total-blocking-time': 50,
      'cumulative-layout-shift': 0,
      ...values
    }
  };
}

function assess(results, referenceResults = [], referenceAvailable = false, context = 'pr-controlled') {
  return assessPerformance(
    context,
    results,
    referenceResults,
    referenceAvailable,
    referenceAvailable ? undefined : 'Reviewed fixed reference is unavailable.'
  );
}

function confirmation(results) {
  return {
    complete: true,
    coverage: {
      runCount: 3,
      routeProfiles: results.length,
      measurementCount: results.length * 3
    },
    results
  };
}

test('uses the context-specific mobile TBT limit for both initial and fresh repeat samples', () => {
  for (const [context, limit] of [['pr-controlled', 300], ['full-experience', 500]]) {
    const at = result('/', 'mobile', { 'total-blocking-time': limit });
    const over = result('/', 'mobile', { 'total-blocking-time': limit + 0.001 });
    assert.equal(assess([at], [], false, context).status, 'passed');
    const initial = assess([over], [], false, context);
    assert.equal(initial.measurementContext, context);
    assert.equal(initial.status, 'confirmation-required');
    assert.equal(initial.initialViolations[0].limit, limit);
    assert.equal(finalizePerformanceAssessment(initial, confirmation([at]), { compatible: true }).status, 'passed');
    const repeated = finalizePerformanceAssessment(initial, confirmation([over]), { compatible: true });
    assert.equal(repeated.status, 'failed');
    assert.equal(repeated.confirmedViolations[0].limit, limit);
    assert.equal(finalizePerformanceAssessment(initial, undefined).status, 'incomplete');
  }
  assert.equal(assess([result('/', 'mobile', { 'total-blocking-time': 300.001 })], [], false, 'full-experience').status, 'passed');
});

test('the remaining budgets and relative LCP thresholds are unchanged in both contexts', () => {
  for (const context of ['pr-controlled', 'full-experience']) {
    const budgets = performanceBudgets(context);
    assert.equal(budgets.mobile['largest-contentful-paint'], 3000);
    assert.equal(budgets.desktop['largest-contentful-paint'], 1500);
    assert.equal(budgets.mobile['cumulative-layout-shift'], 0.1);
    assert.equal(budgets.desktop['cumulative-layout-shift'], 0.1);
    assert.equal(budgets.desktop['total-blocking-time'], 150);
  }
  assert.deepEqual(lcpDeteriorationPolicy, { minimumMilliseconds: 500, minimumPercentage: 25 });
});

test('uses three-run medians and strict profile-specific absolute budget boundaries', () => {
  assert.equal(median([3_001, 2_999, 3_000]), 3_000);
  for (const formFactor of ['mobile', 'desktop']) {
    for (const [metric, limit] of Object.entries(performanceBudgets('pr-controlled')[formFactor])) {
      assert.equal(
        assess([result('/', formFactor, { [metric]: limit })]).status,
        'passed',
        `${formFactor} ${metric} at its limit`
      );
      assert.equal(
        assess([result('/', formFactor, { [metric]: limit + 0.001 })]).status,
        'confirmation-required',
        `${formFactor} ${metric} above its limit`
      );
    }
  }
});

test('isolates analytics execution only in the controlled context', () => {
  assert.equal(
    resolveMeasurementContext(performanceMeasurementContexts.controlled),
    'pr-controlled'
  );
  assert.equal(
    resolveMeasurementContext(performanceMeasurementContexts.full),
    'full-experience'
  );
  assert.deepEqual(analyticsBlockPatterns('pr-controlled'), [
    '*google-analytics.com/*/collect*',
    '*google-analytics.com/collect*',
    '*://www.google.com/g/collect*',
    '*://www.googletagmanager.com/td*',
    '*googletagmanager.com/*',
    '*google-analytics.com/*',
    '*doubleclick.net/*'
  ]);
  assert.deepEqual(analyticsBlockPatterns('full-experience'), [
    '*google-analytics.com/*/collect*',
    '*google-analytics.com/collect*',
    '*://www.google.com/g/collect*',
    '*://www.googletagmanager.com/td*'
  ]);
  assert.throws(() => resolveMeasurementContext('unknown'));
});

test('requires both strict LCP deterioration thresholds against a compatible fixed reference', () => {
  const reference = [result('/', 'mobile', { 'largest-contentful-paint': 1_000 })];
  for (const value of [
    1_000 + lcpDeteriorationPolicy.minimumMilliseconds,
    1_000 * (1 + lcpDeteriorationPolicy.minimumPercentage / 100)
  ]) {
    assert.equal(
      assess([result('/', 'mobile', { 'largest-contentful-paint': value })], reference, true)
        .initialViolations.some(({ criterion }) => criterion === 'reference-deterioration'),
      false
    );
  }
  assert.equal(
    assess(
      [result('/', 'mobile', { 'largest-contentful-paint': 1_501 })],
      reference,
      true
    ).initialViolations[0].criterion,
    'reference-deterioration'
  );
});

test('absolute budgets remain active when the reference is unavailable', () => {
  const assessment = assess([
    result('/', 'mobile', { 'total-blocking-time': 301 })
  ]);
  assert.equal(assessment.status, 'confirmation-required');
  assert.equal(assessment.referenceAvailable, false);
  assert.equal(assessment.initialViolations[0].criterion, 'absolute');
});

test('confirmation measurement selection is restricted to unique generated profiles', () => {
  const routes = ['/', '/moves/'];
  assert.equal(selectMeasurementProfiles(routes).length, 4);
  assert.deepEqual(
    selectMeasurementProfiles(routes, [{ route: '/moves/', formFactor: 'mobile' }]),
    [{ route: '/moves/', formFactor: 'mobile' }]
  );
  for (const invalid of [
    [],
    [{ route: '/missing/', formFactor: 'mobile' }],
    [{ route: '/', formFactor: 'tablet' }],
    [{ route: '/', formFactor: 'mobile' }, { route: '/', formFactor: 'mobile' }],
    [null]
  ]) {
    assert.throws(() => selectMeasurementProfiles(routes, invalid));
  }
});

test('three new compatible measurements confirm or clear each initial route-profile violation', () => {
  const assessment = assess([
    result('/moves/', 'mobile', { 'total-blocking-time': 301 }),
    result('/lenses/', 'desktop', { 'cumulative-layout-shift': 0.101 })
  ]);
  assert.deepEqual(assessment.confirmationProfiles, [
    { route: '/moves/', formFactor: 'mobile' },
    { route: '/lenses/', formFactor: 'desktop' }
  ]);

  const final = finalizePerformanceAssessment(
    assessment,
    confirmation([
      result('/moves/', 'mobile', { 'total-blocking-time': 301 }),
      result('/lenses/', 'desktop', { 'cumulative-layout-shift': 0.1 })
    ]),
    { compatible: true }
  );
  assert.equal(final.status, 'failed');
  assert.deepEqual(final.confirmations.map(({ result: outcome }) => outcome), [
    'confirmed',
    'unconfirmed'
  ]);
});

test('missing, incompatible, incomplete, or mismatched confirmation never passes', () => {
  const initial = assess([
    result('/', 'mobile', { 'total-blocking-time': 301 })
  ]);
  for (const [summary, options] of [
    [undefined, { compatible: false, reason: 'Confirmation run failed.' }],
    [confirmation([]), { compatible: true, reason: 'Affected profile was omitted.' }],
    [confirmation([result()]), { compatible: false, reason: 'Environment changed.' }],
    [{
      ...confirmation([result()]),
      coverage: { runCount: 2, routeProfiles: 1, measurementCount: 2 }
    }, { compatible: true, reason: 'Only two measurements completed.' }]
  ]) {
    const final = finalizePerformanceAssessment(initial, summary, options);
    assert.equal(final.status, 'incomplete');
    assert.equal(final.confirmations[0].result, 'incomplete');
    assert.match(final.confirmationReason, /failed|omitted|changed|measurements/);
  }
});
