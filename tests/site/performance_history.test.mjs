import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  buildComparison,
  isCompleteSummary,
  isDailyPerformanceEvidence,
  loadDailyHistory,
  referenceIsReady
} from '../../scripts/site/compare_performance.mjs';
import { analyticsBlockPatterns, finalizePerformanceAssessment } from '../../scripts/site/performance_policy.mjs';

const sourceSha = 'a'.repeat(40);

const metricKeys = [
  'first-contentful-paint',
  'largest-contentful-paint',
  'speed-index',
  'total-blocking-time',
  'cumulative-layout-shift'
];

function makeSummary({
  eventName = 'schedule',
  branch = 'main',
  lcp = 1_000,
  capturedAt = '2026-11-16T00:00:00.000Z',
  measurementContext = 'full-experience',
  reviewAssessment
} = {}) {
  const routes = ['/', '/know-your-patterns/', '/reflections/', '/reflections/latest/'];
  return {
    schemaVersion: 1,
    complete: true,
    capturedAt,
    source: {
      eventName,
      branch,
      sha: sourceSha,
      runId: '123',
      runUrl: 'https://github.com/basil-one/agency/actions/runs/123'
    },
    coverage: {
      routeCount: 4,
      runCount: 3,
      measurementCount: 24
    },
    environment: {
      runner: 'ubuntu-24.04',
      lighthouse: '13.6.0',
      chrome: '159.0.8154.6',
      ruby: '3.3.13',
      jekyll: '3.10.0',
      node: 'v22.23.4'
    },
    externalScripts: [{
      source: 'https://www.googletagmanager.com/gtag/js',
      samples: 8,
      successful: 8,
      medianTransferBytes: 180_000
    }],
    conditions: measurementContext === 'pr-controlled'
      ? { measurementContext, analyticsBlockedUrlPatterns: analyticsBlockPatterns(measurementContext), externalAnalyticsScriptsBlocked: true }
      : { measurementContext },
    reviewAssessment,
    results: routes.flatMap((route) =>
      ['mobile', 'desktop'].map((formFactor) => ({
        route,
        formFactor,
        values: Object.fromEntries(metricKeys.map((key) => [
          key,
          key === 'largest-contentful-paint'
            ? lcp
            : key === 'cumulative-layout-shift'
              ? 0
              : key === 'total-blocking-time'
                ? 50
                : 500
        ]))
      }))
    )
  };
}

function makeHistory(summaries, status) {
  return {
    status: status ?? (summaries.length === 28 ? 'available' : 'collecting_history'),
    summaries,
    skipped: []
  };
}

function makeRun(id, created_at) {
  return {
    id,
    created_at,
    event: 'schedule',
    head_branch: 'main',
    head_sha: sourceSha,
    status: 'completed'
  };
}

test('requires a complete four-route, three-run summary', () => {
  const summary = makeSummary();
  assert.equal(isCompleteSummary(summary), true);
  assert.equal(referenceIsReady(summary), true);
  assert.equal(referenceIsReady(makeSummary({ measurementContext: 'pr-controlled' })), false);
  for (const key of ['sha', 'runId', 'runUrl']) {
    assert.equal(referenceIsReady({ ...summary, source: { ...summary.source, [key]: undefined } }), false, key);
  }
  assert.equal(isCompleteSummary({ ...summary, coverage: { ...summary.coverage, measurementCount: 8 } }), false);
  assert.equal(referenceIsReady(makeSummary({ eventName: 'pull_request', branch: 'copilot/change' })), false);
});

test('reports unavailable fixed and rolling baselines without fabricating deltas', () => {
  const current = makeSummary({ eventName: 'pull_request', branch: 'copilot/change', lcp: 1_200 });
  const { lines, comparison } = buildComparison(
    current,
    { schemaVersion: 1, status: 'pending' },
    makeHistory([])
  );
  const report = lines.join('\n');

  assert.match(report, /\*\*Fixed reference:\*\* pending review of a complete successful main measurement/);
  assert.match(report, /\*\*Rolling daily-main baseline:\*\* collecting \(0\/28 compatible successful daily-main runs\)/);
  assert.match(report, /No comparison\/deltas available yet/);
  assert.doesNotMatch(report, /^\| `\//m);
  assert.equal(comparison.fixedReference.available, false);
  assert.equal(comparison.deltasAvailable, false);
  assert.equal(comparison.comparisons[0].rollingBaseline, null);
});

test('reports unavailable history without disguising an API error as collecting', () => {
  const history = {
    ...makeHistory([], 'unavailable'),
    reason: 'GitHub Actions API returned HTTP 403.',
    skipped: ['history permission denied']
  };
  const { lines, comparison } = buildComparison(
    makeSummary({ eventName: 'pull_request', branch: 'copilot/change' }),
    undefined,
    history
  );
  const report = lines.join('\n');

  assert.match(report, /\*\*Rolling daily-main baseline:\*\* unavailable \(GitHub Actions API returned HTTP 403\)\./);
  assert.match(report, /\*\*History lookup details:\*\* history permission denied/);
  assert.doesNotMatch(report, /collecting \(0\/28/);
  assert.equal(comparison.history.status, 'unavailable');
  assert.equal(comparison.deltasAvailable, false);
});

test('renders a comparison table when the fixed reference is available', () => {
  const fixed = makeSummary({ lcp: 1_000 });
  const { lines, comparison } = buildComparison(
    makeSummary({ eventName: 'pull_request', branch: 'copilot/change', lcp: 1_200 }),
    fixed,
    makeHistory([])
  );

  assert.match(lines.join('\n'), /^\| Route \| Profile \| Fixed Δ/m);
  assert.match(lines.join('\n'), /^\| `\/` \| mobile \|/m);
  assert.equal(comparison.fixedReference.available, true);
  assert.equal(comparison.deltasAvailable, true);
});

test('separates controlled measurements from full-experience references and history', () => {
  const current = makeSummary({
    eventName: 'pull_request',
    branch: 'copilot/change',
    measurementContext: 'pr-controlled'
  });
  const fixed = makeSummary();
  const history = makeHistory([makeSummary()]);
  const { lines, comparison } = buildComparison(current, fixed, history);

  assert.equal(comparison.measurementContext, 'pr-controlled');
  assert.equal(comparison.fixedReference.available, false);
  assert.match(comparison.fixedReference.reason, /different measurement context/);
  assert.equal(comparison.history.availableDailySamples, 0);
  assert.equal(comparison.history.status, 'unavailable');
  assert.equal(comparison.history.reason, 'Rolling history uses full-experience scheduled-main runs.');
  assert.equal(comparison.deltasAvailable, false);
  assert.equal(comparison.policy.referenceAvailable, false);
  assert.ok(comparison.conditions.includes('measurement context differs'));
  assert.match(lines.join('\n'), /pr-controlled context/);
  assert.match(lines.join('\n'), /not comparable; measurement context differs from the versioned reference/);
  assert.match(lines.join('\n'), /No comparison\/deltas available yet/);

  const { lines: withoutReferenceLines, comparison: withoutReference } = buildComparison(
    current,
    undefined,
    makeHistory([])
  );
  assert.match(withoutReferenceLines.join('\n'), /pending review of a complete successful controlled main measurement/);
  assert.match(withoutReference.fixedReference.reason, /pr-controlled context/);
  assert.match(withoutReference.policy.referenceReason, /absolute budgets remain active/);
  assert.equal(withoutReference.deltasAvailable, false);
});

test('a controlled first-party TBT regression remains blocking without a reference or complete confirmation', () => {
  const current = makeSummary({
    eventName: 'pull_request',
    branch: 'copilot/change',
    measurementContext: 'pr-controlled'
  });
  current.results[0].values['total-blocking-time'] = 301;

  const { comparison } = buildComparison(current, undefined, makeHistory([]));
  assert.equal(comparison.measurementContext, 'pr-controlled');
  assert.equal(comparison.fixedReference.available, false);
  assert.equal(comparison.policy.status, 'confirmation-required');
  assert.deepEqual(comparison.policy.confirmationProfiles, [
    { route: '/', formFactor: 'mobile' }
  ]);
  assert.deepEqual(comparison.policy.initialViolations.map(({ criterion }) => criterion), ['absolute']);

  const incomplete = finalizePerformanceAssessment(
    comparison.policy,
    {
      complete: false,
      coverage: { runCount: 2, routeProfiles: 1, measurementCount: 2 },
      results: [{
        route: '/',
        formFactor: 'mobile',
        values: {
          'largest-contentful-paint': 1_000,
          'total-blocking-time': 301,
          'cumulative-layout-shift': 0
        }
      }]
    },
    { compatible: true }
  );
  assert.equal(incomplete.status, 'incomplete');

  const confirmed = finalizePerformanceAssessment(
    comparison.policy,
    {
      complete: true,
      coverage: { runCount: 3, routeProfiles: 1, measurementCount: 3 },
      results: [{
        route: '/',
        formFactor: 'mobile',
        values: {
          'largest-contentful-paint': 1_000,
          'total-blocking-time': 301,
          'cumulative-layout-shift': 0
        }
      }]
    },
    { compatible: true }
  );
  assert.equal(confirmed.status, 'failed');
  assert.equal(confirmed.confirmedViolations[0].criterion, 'absolute');
});

test('keeps legacy summaries without a context field compatible as full-experience evidence', () => {
  const current = makeSummary({ eventName: 'pull_request', branch: 'copilot/change' });
  const reference = makeSummary();
  delete current.conditions.measurementContext;
  delete reference.conditions.measurementContext;

  const { comparison } = buildComparison(current, reference, makeHistory([reference]));

  assert.equal(comparison.fixedReference.available, true);
  assert.equal(comparison.history.availableDailySamples, 1);
  assert.equal(comparison.measurementContext, 'full-experience');
});

test('keeps 28-sample rolling history informational while the fixed-reference policy requires confirmation', () => {
  const prior = Array.from({ length: 28 }, (_, index) =>
    makeSummary({
      lcp: 1_000 + index,
      capturedAt: new Date(Date.UTC(2026, 9, index + 1)).toISOString()
    })
  );
  const current = makeSummary({ eventName: 'schedule', branch: 'main', lcp: 1_600 });
  const fixed = makeSummary({ lcp: 1_000 });
  const { lines, comparison } = buildComparison(current, fixed, makeHistory(prior));
  const report = lines.join('\n');

  assert.equal(comparison.history.provenance.length, 28);
  assert.equal(comparison.history.requiredDailySamples, 28);
  assert.match(report, /28\/28 compatible successful daily-main runs; available/);
  assert.match(report, /\+587 ms \(\+57\.9%\)/);
  assert.match(report, /Rolling comparisons are informational/);
  assert.equal(comparison.deltasAvailable, true);
  assert.equal(comparison.policy.status, 'confirmation-required');
  assert.equal(comparison.policy.confirmationProfiles.length, 8);
});

test('accepts observed Ruby and Node patch drift while preserving exact recorded versions', () => {
  const current = makeSummary();
  current.environment.ruby = 'ruby 3.3.14 (2026-11-19 revision f4c37f481b) [x86_64-linux]';
  current.environment.node = 'v22.23.4';
  const previousNov18 = makeSummary();
  previousNov18.environment.ruby = 'ruby 3.3.13 (2026-10-23 revision af48f08f21) [x86_64-linux]';
  previousNov18.environment.node = 'v22.23.4';
  const previousNov19 = makeSummary();
  previousNov19.environment.ruby = 'ruby 3.3.14 (2026-11-19 revision f4c37f481b) [x86_64-linux]';
  previousNov19.environment.node = 'v22.23.5';
  const history = makeHistory(Array.from({ length: 28 }, (_, index) =>
    structuredClone(index % 2 ? previousNov18 : previousNov19)
  ));

  const { lines, comparison } = buildComparison(current, previousNov18, history);

  assert.equal(comparison.history.status, 'available');
  assert.equal(comparison.history.availableDailySamples, 28);
  assert.equal(comparison.fixedReference.available, true);
  assert.deepEqual(comparison.conditions, []);
  assert.match(lines.join('\n'), /Ruby and Node must match by major\.minor/);
  assert.equal(current.environment.ruby, 'ruby 3.3.14 (2026-11-19 revision f4c37f481b) [x86_64-linux]');
  assert.equal(current.environment.node, 'v22.23.4');
  const pendingReference = buildComparison(
    current,
    { schemaVersion: 1, status: 'pending' },
    history
  ).comparison;
  assert.equal(pendingReference.history.availableDailySamples, 28);
  assert.equal(pendingReference.fixedReference.available, false);
  const collecting = buildComparison(
    current,
    previousNov18,
    makeHistory(Array.from({ length: 27 }, (_, index) =>
      structuredClone(index % 2 ? previousNov18 : previousNov19)
    ))
  ).comparison;
  assert.match(collecting.history.reason, /Ruby and Node major\.minor; other versions exact/);
});

test('rejects different runtime major.minor and exact-measured tool or platform versions', () => {
  const incompatibleEnvironments = [
    ['ruby', 'ruby 3.2.14 (2026-11-19 revision f4c37f481b) [x86_64-linux]', 'Ruby major.minor version differs'],
    ['node', 'v21.23.4', 'Node major.minor version differs'],
    ['lighthouse', '13.6.1', 'Lighthouse version/environment differs'],
    ['chrome', '159.0.8154.7', 'Chrome version/environment differs'],
    ['runner', 'ubuntu-24.04.1', 'runner version/environment differs'],
    ['jekyll', 'jekyll 3.10.1', 'Jekyll version/environment differs'],
    ['chrome', undefined, 'Chrome version/environment is missing']
  ];

  for (const [key, value, diagnostic] of incompatibleEnvironments) {
    const current = makeSummary();
    const baseline = makeSummary();
    baseline.environment[key] = value;
    const { comparison } = buildComparison(current, baseline, makeHistory([baseline]));
    assert.equal(comparison.history.availableDailySamples, 0, `${key} mismatch excludes rolling sample`);
    assert.equal(comparison.fixedReference.available, false, `${key} mismatch excludes fixed reference`);
    assert.ok(comparison.conditions.includes(diagnostic), `${key} mismatch is reported`);
  }
});

test('fails closed on missing or malformed Ruby and Node versions', () => {
  const invalidVersions = [
    ['ruby', undefined],
    ['ruby', ''],
    ['ruby', 'ruby 3.3'],
    ['ruby', '3.3.14-not-a-runtime-output'],
    ['node', undefined],
    ['node', ''],
    ['node', 'v22.23'],
    ['node', 'node v22.23.4']
  ];

  for (const target of ['current', 'baseline']) {
    for (const [key, value] of invalidVersions) {
      const current = makeSummary();
      const baseline = makeSummary();
      const invalid = target === 'current' ? current : baseline;
      invalid.environment[key] = value;
      const { comparison } = buildComparison(current, baseline, makeHistory([baseline]));
      assert.equal(comparison.history.availableDailySamples, 0, `${target} ${key} ${value} excludes rolling sample`);
      assert.equal(comparison.fixedReference.available, false, `${target} ${key} ${value} excludes fixed reference`);
      assert.ok(
        comparison.conditions.includes(`${key === 'ruby' ? 'Ruby' : 'Node'} version is missing or unparseable`),
        `${target} ${key} ${value} is reported as unknown`
      );
    }
  }
});

test('preserves legacy scheduled and new orchestrated Lighthouse history provenance', () => {
  const summary = makeSummary();
  const legacyRun = {
    id: '123',
    event: 'schedule',
    head_branch: 'main',
    head_sha: sourceSha,
    status: 'completed',
    conclusion: 'success'
  };
  assert.equal(
    isDailyPerformanceEvidence(summary, legacyRun, 'performance-integrity.yml'),
    true
  );
  assert.equal(
    isDailyPerformanceEvidence(summary, legacyRun, 'site-performance-integrity.yml'),
    true
  );
  assert.equal(
    isDailyPerformanceEvidence(summary, legacyRun, 'quality-pulse.yml', true),
    true
  );
  assert.equal(
    isDailyPerformanceEvidence(summary, { ...legacyRun, conclusion: 'failure' }, 'performance-integrity.yml'),
    false
  );
  assert.equal(
    isDailyPerformanceEvidence(summary, legacyRun, 'quality-pulse.yml', false),
    false
  );
  assert.equal(
    isDailyPerformanceEvidence(summary, { ...legacyRun, event: 'workflow_dispatch' }, 'quality-pulse.yml', true),
    false
  );
  assert.equal(
    isDailyPerformanceEvidence(summary, { ...legacyRun, event: 'pull_request' }, 'quality-pulse.yml', true),
    false
  );
  assert.equal(
    isDailyPerformanceEvidence(summary, { ...legacyRun, head_branch: 'copilot/change' }, 'quality-pulse.yml', true),
    false
  );
  assert.equal(
    isDailyPerformanceEvidence(
      { ...summary, source: { ...summary.source, runId: '999' } },
      legacyRun,
      'quality-pulse.yml',
      true
    ),
    false
  );
});

test('daily history rejects controlled and wrong or missing revision provenance', () => {
  const summary = makeSummary();
  delete summary.conditions.measurementContext;
  const run = { ...makeRun(123), conclusion: 'success' };
  assert.equal(isDailyPerformanceEvidence(summary, run, 'performance-integrity.yml'), true);
  assert.equal(isDailyPerformanceEvidence(makeSummary({ measurementContext: 'pr-controlled' }),
    run, 'site-performance-integrity.yml'), false);
  for (const sha of ['b'.repeat(40), undefined]) {
    assert.equal(isDailyPerformanceEvidence({ ...summary, source: { ...summary.source, sha } },
      run, 'site-performance-integrity.yml'), false);
  }
});

test('uses corrected full-experience baselines and preserves the audited controlled reference', () => {
  const legacy = makeSummary({ lcp: 750 });
  const full = makeSummary({ measurementContext: 'full-experience' });
  full.conditions.analyticsBlockedUrlPatterns = analyticsBlockPatterns('full-experience');
  const comparison = buildComparison(full, legacy, makeHistory([legacy, full])).comparison;
  assert.equal(comparison.fixedReference.available, false);
  assert.match(comparison.fixedReference.reason, /different analytics collection blocking/);
  assert.equal(comparison.history.availableDailySamples, 1);
  assert.equal(comparison.policy.referenceAvailable, false);
  assert.equal(buildComparison(full, full, makeHistory([])).comparison.fixedReference.available, true);

  const controlled = makeSummary({ measurementContext: 'pr-controlled', eventName: 'workflow_dispatch' });
  const reference = structuredClone(controlled);
  reference.conditions.analyticsBlockedUrlPatterns = [
    '*google-analytics.com/*/collect*',
    '*googletagmanager.com/*',
    '*google-analytics.com/*',
    '*doubleclick.net/*'
  ];
  const reviewed = buildComparison(controlled, reference, makeHistory([])).comparison;
  assert.equal(reviewed.fixedReference.available, true);
  assert.equal(reviewed.history.status, 'unavailable');
  delete reference.conditions.externalAnalyticsScriptsBlocked;
  assert.equal(buildComparison(controlled, reference, makeHistory([])).comparison.fixedReference.available, false);
});

test('history loads prior standalone runs and successful performance jobs from orchestrated runs', async () => {
  const runs = {
    'performance-integrity.yml': [{
      ...makeRun('legacy-run', '2026-11-16T06:17:00Z'),
      conclusion: 'success'
    }],
    'site-performance-integrity.yml': [{
      ...makeRun('renamed-run', '2026-11-17T06:17:00Z'),
      conclusion: 'success'
    }],
    'quality-pulse.yml': [
      { ...makeRun('orchestrated-run', '2026-11-18T06:17:00Z'), conclusion: 'failure' },
      { ...makeRun('failed-performance-run', '2026-11-17T06:17:00Z'), conclusion: 'success' },
      { ...makeRun('manual-run', '2026-11-19T06:17:00Z'), event: 'workflow_dispatch' },
      { ...makeRun('pull-request-run', '2026-11-15T06:17:00Z'), event: 'pull_request' },
      { ...makeRun('branch-run', '2026-11-14T06:17:00Z'), head_branch: 'copilot/change' }
    ]
  };
  const performanceJobs = {
    'orchestrated-run': [{
      name: 'Quality Pulse / Performance Integrity',
      status: 'completed',
      conclusion: 'success'
    }],
    'failed-performance-run': [{
      name: 'Performance Integrity',
      status: 'completed',
      conclusion: 'failure'
    }]
  };
  const artifacts = { 'legacy-run': 901, 'renamed-run': 903, 'orchestrated-run': 902 };
  let downloadedArtifact;
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/actions/workflows/performance-integrity.yml/runs')) {
      return { ok: true, json: async () => ({ workflow_runs: runs['performance-integrity.yml'] }) };
    }
    if (url.pathname.endsWith('/actions/workflows/site-performance-integrity.yml/runs')) {
      return { ok: true, json: async () => ({ workflow_runs: runs['site-performance-integrity.yml'] }) };
    }
    if (url.pathname.endsWith('/actions/workflows/quality-pulse.yml/runs')) {
      return { ok: true, json: async () => ({ workflow_runs: runs['quality-pulse.yml'] }) };
    }
    const jobsMatch = url.pathname.match(/\/actions\/runs\/([^/]+)\/jobs$/);
    if (jobsMatch) {
      return {
        ok: true,
        json: async () => ({
          total_count: performanceJobs[jobsMatch[1]].length,
          jobs: performanceJobs[jobsMatch[1]]
        })
      };
    }
    const artifactsMatch = url.pathname.match(/\/actions\/runs\/([^/]+)\/artifacts$/);
    if (artifactsMatch) {
      return {
        ok: true,
        json: async () => ({
          artifacts: [{
            name: 'performance-summary',
            expired: false,
            size_in_bytes: 10,
            id: artifacts[artifactsMatch[1]]
          }]
        })
      };
    }
    const downloadMatch = url.pathname.match(/\/actions\/artifacts\/(\d+)\/zip$/);
    if (downloadMatch) {
      downloadedArtifact = Number(downloadMatch[1]);
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) };
    }
    throw new Error(`Unexpected request: ${url.pathname}`);
  };
  const unzipImpl = () => {
    const runId = downloadedArtifact === 902
      ? 'orchestrated-run'
      : downloadedArtifact === 903
        ? 'renamed-run'
        : 'legacy-run';
    const summary = makeSummary({
      capturedAt: runId === 'orchestrated-run'
        ? '2026-11-18T06:30:00Z'
        : '2026-11-16T06:30:00Z'
    });
    summary.source.runId = runId;
    summary.source.runUrl = `https://github.com/basil-one/agency/actions/runs/${runId}`;
    return JSON.stringify(summary);
  };

  const history = await loadDailyHistory({
    fetchImpl,
    token: 'test-token',
    repository: 'basil-one/agency',
    unzipImpl
  });
  assert.equal(history.status, 'collecting_history');
  assert.deepEqual(history.summaries.map((summary) => summary.source.runId), [
    'orchestrated-run',
    'renamed-run',
    'legacy-run'
  ]);
  assert.ok(history.skipped.some((item) => item.includes('failed-performance-run')));
  assert.equal(history.summaries.some((summary) => summary.source.runId === 'manual-run'), false);
  assert.equal(history.summaries.some((summary) => summary.source.runId === 'pull-request-run'), false);
  assert.equal(history.summaries.some((summary) => summary.source.runId === 'branch-run'), false);
});

test('a missing legacy workflow does not prevent renamed workflow history from loading', async () => {
  const run = { ...makeRun('renamed-run', '2026-11-17T06:17:00Z'), conclusion: 'success' };
  const summary = makeSummary();
  summary.source.runId = run.id;
  const requestedWorkflows = [];
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/actions/workflows/performance-integrity.yml/runs')) {
      requestedWorkflows.push('legacy');
      return { ok: false, status: 404 };
    }
    if (url.pathname.endsWith('/actions/workflows/site-performance-integrity.yml/runs')) {
      requestedWorkflows.push('renamed');
      return { ok: true, json: async () => ({ workflow_runs: [run] }) };
    }
    if (url.pathname.endsWith('/actions/workflows/quality-pulse.yml/runs')) {
      requestedWorkflows.push('pulse');
      return { ok: true, json: async () => ({ workflow_runs: [] }) };
    }
    if (url.pathname.endsWith(`/actions/runs/${run.id}/artifacts`)) {
      return {
        ok: true,
        json: async () => ({
          artifacts: [{
            name: 'performance-summary',
            expired: false,
            size_in_bytes: 10,
            id: 901
          }]
        })
      };
    }
    if (url.pathname.endsWith('/actions/artifacts/901/zip')) {
      return { ok: true, arrayBuffer: async () => Buffer.from('archive') };
    }
    throw new Error(`Unexpected GitHub request: ${url.pathname}`);
  };
  const history = await loadDailyHistory({
    fetchImpl,
    unzipImpl: () => JSON.stringify(summary),
    token: 'test-token',
    repository: 'basil-one/agency'
  });

  assert.deepEqual(requestedWorkflows, ['legacy', 'renamed', 'pulse']);
  assert.equal(history.summaries.length, 1);
  assert.equal(history.summaries[0].source.runId, 'renamed-run');
  assert.ok(history.skipped.some((item) => item.includes('legacy performance workflow lookup returned HTTP 404')));
});

test('does not compare with history collected under different tools', () => {
  const prior = Array.from({ length: 28 }, (_, index) => {
    const summary = makeSummary({
      capturedAt: new Date(Date.UTC(2026, 9, index + 1)).toISOString()
    });
    summary.environment.chrome = 'different-version';
    return summary;
  });
  const { lines, comparison } = buildComparison(
    makeSummary({ eventName: 'pull_request', branch: 'copilot/change', lcp: 1_200 }),
    undefined,
    makeHistory(prior)
  );

  assert.match(lines.join('\n'), /0\/28 compatible successful daily-main runs\)/);
  assert.equal(comparison.history.provenance.length, 0);
  assert.equal(comparison.comparisons[0].rollingBaseline, null);
});

test('comparison CLI rejects the wrong context or incompatible confirmation evidence', () => {
  const script = resolve('scripts/site/compare_performance.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'agency-performance-context-'));
  try {
    const context = 'pr-controlled';
    const initial = makeSummary({ measurementContext: context, eventName: 'pull_request', branch: 'review', lcp: 1_000 });
    initial.conditions = {
      measurementContext: context,
      site: 'Jekyll production build served locally',
      mobile: 'Lighthouse default mobile configuration',
      desktop: 'Lighthouse desktop preset',
      labOnly: true,
      analyticsCollectionBlocked: true,
      externalAnalyticsScriptsBlocked: true,
      analyticsBlockedUrlPatterns: analyticsBlockPatterns(context)
    };
    const target = initial.results[0];
    target.values['largest-contentful-paint'] = 3_010;
    const confirmation = {
      ...initial,
      coverage: { runCount: 3, routeProfiles: 1, measurementCount: 3 },
      results: [{ ...target, values: { ...target.values, 'largest-contentful-paint': 900 } }]
    };
    for (const path of ['initial', 'confirmation']) mkdirSync(join(directory, path));
    const writeJson = (path, data) => writeFileSync(join(directory, path), JSON.stringify(data));
    const comparisonPath = 'initial/performance-comparison.json';
    const readComparison = () => JSON.parse(readFileSync(join(directory, comparisonPath), 'utf8'));
    const compare = (selected, ...flags) => spawnSync(process.execPath, [script, ...flags], {
      cwd: directory,
      encoding: 'utf8',
      env: {
        ...process.env, GITHUB_OUTPUT: '',
        PERFORMANCE_CONTEXT: selected, PERFORMANCE_REPORT_DIR: join(directory, 'initial'),
        PERFORMANCE_HISTORY_PATH: join(directory, 'unavailable-history.json'),
        PERFORMANCE_REFERENCE_PATH: join(directory, 'unavailable-reference.json'),
        PERFORMANCE_CONFIRMATION_REPORT_DIR: join(directory, 'confirmation')
      }
    });

    writeJson('initial/performance-summary.json', initial);
    const mismatched = compare('full-experience');
    assert.equal(mismatched.status, 1);
    assert.match(mismatched.stderr, /selected measurement context/);
    const measured = compare(context);
    assert.equal(measured.status, 0, measured.stderr);
    const comparison = readComparison();
    assert.equal(comparison.policy.status, 'confirmation-required');

    writeJson(comparisonPath, { ...comparison, measurementContext: 'full-experience' });
    assert.equal(compare(context, '--finalize').status, 1);
    writeJson(comparisonPath, comparison);
    for (const [evidence, reason] of [
      [{ source: { ...confirmation.source, branch: 'other' } }, /different or incomplete event, branch, revision, or run/],
      [{ source: { ...confirmation.source, runId: undefined } }, /different or incomplete event, branch, revision, or run/],
      [{ conditions: { ...confirmation.conditions, measurementContext: 'full-experience' } }, /context differs/],
      [{ conditions: { ...confirmation.conditions, analyticsBlockedUrlPatterns: undefined } }, /analytics block settings/],
      [{ conditions: { ...confirmation.conditions, analyticsBlockedUrlPatterns: analyticsBlockPatterns('full-experience') } }, /analytics block settings/]
    ]) {
      writeJson('confirmation/performance-summary.json', { ...confirmation, ...evidence });
      const rejected = compare(context, '--finalize');
      assert.equal(rejected.status, 1, rejected.stderr);
      assert.equal(readComparison().policy.status, 'incomplete');
      assert.match(readComparison().policy.confirmationReason, reason);
    }

    writeJson('confirmation/performance-summary.json', confirmation);
    const confirmed = compare(context, '--finalize');
    assert.equal(confirmed.status, 0, confirmed.stderr);
    assert.equal(readComparison().policy.status, 'passed');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
