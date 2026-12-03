// An idle browser is closed after the last render and comes back on demand; it is never closed under an open page.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BROWSER_IDLE_SECONDS = '1';
const { getBrowser, closeBrowser, browserIdle } = await import('../src/renderer.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('browser: closed a moment after the last use, started again by the next one', async () => {
  const first = await getBrowser();
  assert.equal(first.isConnected(), true);
  browserIdle();
  await sleep(2600);
  assert.equal(first.isConnected(), false, 'closed once idle');
  const second = await getBrowser();
  assert.notEqual(second, first, 'a fresh browser');
  assert.equal(second.isConnected(), true, 'and it works');
  const ctx = await second.newContext();
  await ctx.close();
  await closeBrowser();
});

test('browser: never closed while a page is open', async () => {
  const b = await getBrowser();
  const ctx = await b.newContext();
  const page = await ctx.newPage();
  browserIdle();
  await sleep(2600);
  assert.equal(b.isConnected(), true, 'still open under a page');
  await page.setContent('<p>still works</p>');
  await ctx.close();
  browserIdle();
  await sleep(2600);
  assert.equal(b.isConnected(), false, 'closed after the page was closed');
  await closeBrowser();
});
