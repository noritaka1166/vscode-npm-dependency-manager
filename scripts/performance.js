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
          if (message.type === 'findUnused') window.scanRequested = true;
          if (message.type === 'uninstall') window.removed = message.indices;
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
    const table = page.getByRole('table', { name: 'Dependencies' });
    assert.equal(await table.getByRole('columnheader').count(), 11);
    assert.equal(await table.getByRole('rowheader').count(), 500);
    assert.equal(await table.getByRole('row').nth(1).getByRole('cell').count(), 10);
    const scroller = page.locator('.tableScroller');
    const action = table.getByRole('columnheader', { name: 'Action', exact: true });
    const bounds = await scroller.boundingBox();
    assert.ok((await action.boundingBox()).width <= 96);
    const left = page.getByRole('button', { name: 'Scroll left' });
    const right = page.getByRole('button', { name: 'Scroll right' });
    await right.waitFor({ state: 'visible' });
    assert.ok(await left.isDisabled());
    await right.click();
    await page.waitForFunction(() => document.querySelector('.tableScroller').scrollLeft > 0);
    await left.click();
    await page.waitForFunction(() => document.querySelector('.tableScroller').scrollLeft === 0);
    await page.setViewportSize({ width: 1600, height: 900 });
    await right.waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 1086, height: 900 });
    await right.waitFor({ state: 'visible' });
    assert.ok((await action.boundingBox()).x >= bounds.x);
    assert.ok(await scroller.evaluate((el) => el.scrollWidth > el.clientWidth));
    const rightEdge = await action.evaluate((el) => el.getBoundingClientRect().right);
    assert.ok(rightEdge <= bounds.x + bounds.width);
    await scroller.focus();
    await page.keyboard.press('End');
    await scroller.evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
    });
    assert.ok(
      Math.abs((await action.evaluate((el) => el.getBoundingClientRect().right)) - rightEdge) < 12
    );
    await page.locator('#skipToDependencies').focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'dependenciesTitle');
    const update = await page.locator('#batchRun').boundingBox();
    const remove = await page.locator('#batchRemove').boundingBox();
    assert.equal(remove.x - update.x - update.width, 8);
    assert.ok((await page.locator('#findUnused').boundingBox()).x > remove.x + remove.width);
    await page.click('#findUnused');
    assert.equal(await page.evaluate(() => window.scanRequested), true);
    await page.click('#batchRun');
    await page.click('#batchRemove');
    assert.deepEqual(
      await page.evaluate(() => window.removed),
      await page.evaluate(() => window.batch)
    );
    assert.deepEqual(
      (await page.evaluate(() => window.batch)).sort((a, b) => a - b),
      Array.from({ length: 500 }, (_, i) => i).filter((i) => String(i).startsWith('2'))
    );
    await page.setViewportSize({ width: 600, height: 900 });
    await page.waitForSelector('.packageCard [data-batch-index]');
    assert.equal(await page.locator('.packageCard [data-batch-index]:checked').count(), 111);
    assert.ok(await page.locator('.batchBar').evaluate((el) => el.scrollWidth <= el.clientWidth));
    await page.click('#offlineButton');
    assert.equal(await page.evaluate(() => window.offlineRequest), true);
    const showProjects = () =>
      page.evaluate(() => {
        const row = {
          name: 'example',
          type: 'dependencies',
          currentVersion: '^1',
          resolvedVersion: '1.0.0',
          previousVersion: '2.0.0',
          cachedAt: Date.now(),
          auditStatus: 'unknown',
          lockStatus: 'locked',
          projectPath: 'a/package.json',
          projectLabel: 'a/package.json',
          versionDifference: '1.0.0, 1.1.0'
        };
        const send = (data) =>
          window.dispatchEvent(new MessageEvent('message', { origin: location.origin, data }));
        send({
          type: 'state',
          dependencies: [
            row,
            { ...row, projectLabel: 'b/package.json', projectPath: 'b/package.json' }
          ],
          offline: true,
          searchQuery: '',
          differenceCount: 1
        });
      });
    await showProjects();
    await page.locator('.packageCard .name').nth(1).press('Enter');
    assert.match(await page.locator('.packageCard').first().innerText(), /previous/);
    assert.equal(await page.locator('.packageCard .versionWarning').count(), 2);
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
    assert.equal(await page.evaluate(() => document.activeElement.id), 'packageTitle');
    await page.locator('#backButton').press('Enter');
    await showProjects();
    assert.equal(
      await page.evaluate(() => document.activeElement.dataset.projectPath),
      'b/package.json'
    );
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
