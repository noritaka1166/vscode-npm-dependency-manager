const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright-core');

const budgets = { render: 300, search: 15, narrow: 25, clear: 75 };

function benchmark() {
  const dependencies = Array.from({ length: 500 }, (_, i) => ({
    name: `sample-${i}`,
    description: 'Example HTTP client for the dashboard benchmark',
    type: i % 2 ? 'dependencies' : 'devDependencies',
    license: 'MIT',
    currentVersion: '^1.0.0',
    resolvedVersion: '1.0.0',
    latestVersion: '2.0.0',
    resolvedPublishedAt: '2024-01-01',
    latestPublishedAt: '2025-01-01',
    lockStatus: 'locked',
    updateType: 'major',
    batchEligible: true,
    auditStatus: i % 5 ? 'ok' : 'vulnerable'
  }));
  const state = {
    type: 'state',
    dependencies,
    searchQuery: '',
    visibleColumns: [
      'type',
      'license',
      'current',
      'lock',
      'currentPublished',
      'latest',
      'latestPublished',
      'update',
      'risk',
      'action'
    ]
  };
  function measure(action) {
    const start = performance.now();
    action();
    // Force style and layout before stopping the clock.
    document.body.getBoundingClientRect();
    return performance.now() - start;
  }
  const rowSelector = '#dependencyTable .row:not(.head)';
  const samples = [];
  for (let i = 0; i < 9; i++) {
    const render = measure(() => {
      window.dispatchEvent(new MessageEvent('message', { origin: location.origin, data: state }));
    });
    const rows = [...document.querySelectorAll(rowSelector)];
    if (
      rows.length !== 500 ||
      document.querySelectorAll('.columnHeader').length !== 11 ||
      document.querySelector('.packageCard')
    ) {
      throw new Error('Expected 500 table rows, 11 columns and no mobile cards');
    }
    const input = document.getElementById('searchInput');
    function searchFor(query, count) {
      const duration = measure(() => {
        input.value = query;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const current = document.querySelectorAll(rowSelector);
      if (current.length !== rows.length || rows.some((row, index) => row !== current[index])) {
        throw new Error('Search rebuilt the table rows');
      }
      const visible = rows.filter((row) => row.getClientRects().length);
      if (
        visible.length !== count ||
        visible.some((row) => !row.querySelector('.name').dataset.package.includes(query))
      ) {
        throw new Error(
          `Expected ${count} matching packages for "${query}", got ${visible.length}`
        );
      }
      return duration;
    }
    const search = searchFor('sample-', 500);
    document.getElementById('batchAll').click();
    const narrow = searchFor('sample-2', 111);
    const clear = searchFor('', 500);
    if (
      document.querySelectorAll('[data-batch-index]:checked').length !== 111 ||
      !document.getElementById('batchAll').indeterminate
    )
      throw new Error('Hidden packages remained selected');
    if (i >= 2) samples.push({ render, search, narrow, clear });
  }
  return samples;
}

async function main() {
  const browser = await chromium.launch(
    process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }
  );
  try {
    const page = await browser.newPage({ viewport: { width: 1086, height: 900 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setContent('<main id="app"></main>');
    await page.evaluate(() => {
      window.acquireVsCodeApi = () => ({
        getState: () => ({}),
        setState() {},
        postMessage(message) {
          if (message.type === 'setOffline') window.offlineRequest = message.enabled;
          if (message.type === 'runBatch') window.batch = message.indices;
        }
      });
    });
    await page.addStyleTag({ path: 'media/styles.css' });
    for (const path of [
      'node_modules/dompurify/dist/purify.min.js',
      'out/media/dependency-search.js',
      'out/media/main.js'
    ]) {
      await page.addScriptTag({ path });
    }
    const samples = await page.evaluate(benchmark);
    await page.click('#batchRun');
    assert.deepEqual(
      (await page.evaluate(() => window.batch)).sort((a, b) => a - b),
      Array.from({ length: 500 }, (_, i) => i).filter((i) => String(i).startsWith('2'))
    );
    await page.setViewportSize({ width: 600, height: 900 });
    await page.waitForSelector('.packageCard [data-batch-index]');
    assert.equal(await page.locator('.packageCard [data-batch-index]:checked').count(), 111);
    await page.click('#offlineButton');
    assert.equal(await page.evaluate(() => window.offlineRequest), true);
    await page.evaluate(() => {
      const row = {
        name: 'example',
        type: 'dependencies',
        currentVersion: '^1',
        resolvedVersion: '1.0.0',
        previousVersion: '2.0.0',
        cachedAt: Date.now(),
        auditStatus: 'unknown',
        lockStatus: 'locked',
        projectLabel: 'a/package.json',
        versionDifference: '1.0.0, 1.1.0'
      };
      const send = (data) =>
        window.dispatchEvent(new MessageEvent('message', { origin: location.origin, data }));
      send({
        type: 'state',
        dependencies: [row],
        offline: true,
        searchQuery: '',
        differenceCount: 1
      });
    });
    assert.match(await page.locator('.packageCard').innerText(), /previous/);
    assert.equal(await page.locator('.packageCard .versionWarning').count(), 1);
    assert.equal(await page.locator('[data-update-package]').count(), 0);
    await page.evaluate(() =>
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: location.origin,
          data: {
            type: 'detail',
            detail: {
              name: 'example',
              localOnly: true,
              lockInfo: {},
              auditStatus: 'unknown',
              packageManager: { id: 'pnpm' }
            }
          }
        })
      )
    );
    assert.equal(await page.locator('#refreshPackageButton').isDisabled(), true);
    assert.deepEqual(errors, []);
    const report = [
      '## Dashboard performance (500 packages, 11 columns)',
      '| Operation | Median (ms) | Limit (ms) |',
      '| --- | ---: | ---: |'
    ];
    const failed = [];
    for (const [key, limit] of Object.entries(budgets)) {
      const values = samples.map((sample) => sample[key]).sort((a, b) => a - b);
      const median = values[Math.floor(values.length / 2)];
      report.push(`| ${key} | ${median.toFixed(1)} | ${limit} |`);
      if (median > limit) failed.push(key);
    }
    console.log(report.join('\n'));
    if (process.env.GITHUB_STEP_SUMMARY)
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report.join('\n')}\n`);
    assert.equal(failed.length, 0, `Performance budget exceeded: ${failed.join(', ')}`);
  } finally {
    await browser.close();
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
