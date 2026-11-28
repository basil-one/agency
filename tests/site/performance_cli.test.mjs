import assert from 'node:assert/strict';
import test from 'node:test';
import { getFlags } from 'lighthouse/cli/cli-flags.js';
import { assertLighthouseAnalyticsEvidence, buildLighthouseArgs } from '../../scripts/site/measure_performance.mjs';
import { analyticsBlockPatterns } from '../../scripts/site/performance_policy.mjs';

function parsedArgs(formFactor, measurementContext) {
  const args = buildLighthouseArgs({
    url: 'http://127.0.0.1:4000/',
    outputPath: '/tmp/performance-report.json',
    formFactor,
    measurementContext
  });
  return { args, flags: getFlags(args, { noExitOnFailure: true }) };
}

test('passes every controlled blocking pattern to Lighthouse as repeated options', () => {
  const { args, flags } = parsedArgs('mobile', 'pr-controlled');
  const expected = analyticsBlockPatterns('pr-controlled');

  assert.deepEqual(flags.blockedUrlPatterns, expected);
  assert.equal(args.filter((argument) => argument === '--blocked-url-patterns').length, expected.length);
  assert.equal(flags._[0], 'http://127.0.0.1:4000/');
  assert.equal(flags.outputPath, '/tmp/performance-report.json');
  assert.equal(flags.preset, undefined);
});

test('full-experience retains external scripts and desktop preset parsing', () => {
  const { args, flags } = parsedArgs('desktop', 'full-experience');
  const expected = analyticsBlockPatterns('full-experience');

  assert.deepEqual(flags.blockedUrlPatterns, expected);
  assert.equal(args.filter((argument) => argument === '--blocked-url-patterns').length, expected.length);
  assert.equal(flags.preset, 'desktop');
});

test('rejects unknown form factors and measurement contexts before Lighthouse runs', () => {
  assert.throws(
    () => buildLighthouseArgs({
      url: 'http://127.0.0.1:4000/',
      outputPath: '/tmp/performance-report.json',
      formFactor: 'tablet',
      measurementContext: 'pr-controlled'
    }),
    /Unknown Lighthouse form factor/
  );
  assert.throws(
    () => buildLighthouseArgs({
      url: 'http://127.0.0.1:4000/',
      outputPath: '/tmp/performance-report.json',
      formFactor: 'mobile',
      measurementContext: 'unknown'
    }),
    /Unknown performance measurement context/
  );
});

test('requires the effective block settings and checks actual collection requests in both contexts', () => {
  for (const context of ['full-experience', 'pr-controlled']) {
    const patterns = analyticsBlockPatterns(context);
    const request = (url, statusCode = -1, transferSize = 0) => ({ url, statusCode, transferSize, finished: true });
    const report = (items, blockedUrlPatterns = patterns) => ({
      configSettings: { blockedUrlPatterns },
      audits: { 'network-requests': { details: { items } } }
    });
    const tag = request('https://www.googletagmanager.com/gtag/js', context === 'full-experience' ? 200 : -1);
    const endpoints = [
      'https://www.google.com/g/collect?v=2',
      'https://www.google-analytics.com/g/collect?v=2',
      'https://region1.google-analytics.com/collect?v=2',
      'https://www.googletagmanager.com/td?v=2'
    ];
    assertLighthouseAnalyticsEvidence(report([tag, ...endpoints.map((url) => request(url))]), patterns, '/');
    assertLighthouseAnalyticsEvidence(report([tag]), patterns, '/');
    assert.throws(() => assertLighthouseAnalyticsEvidence(report([tag], patterns.slice(1)), patterns, '/'),
      /unexpected analytics block settings/);
    assert.throws(() => assertLighthouseAnalyticsEvidence(report(undefined), patterns, '/'),
      /missing network request evidence/);
    for (const url of endpoints) {
      assert.throws(() => assertLighthouseAnalyticsEvidence(report([tag, request(url, 204, 270)]), patterns, '/'),
        /could not verify blocking/);
    }
  }
});
