// The manager panel's "This tablet" card must contain its own content, at every size the tablet
// actually runs at.
//
// 1280x800 was not enough (M6-0, rc2): on the real Pixel Tablet, Android's status and navigation
// bars take a slice of that, so the page is nearer 680-720 tall — and with M6a's Trial row the list
// scrolled, the overlay scrollbar was painted over the right-aligned values ("Connecte", "Ye") and
// App version was out of sight altogether (Isanka, 1 Jan 2027). The card now keeps the few rows a
// manager watches full size and puts the technical facts in a compact two-column Details grid.
'use strict';
const { test, expect } = require('@playwright/test');
const fake = require('./fake-apps-script');
const h = require('./helpers');

let server;

test.beforeAll(async () => {
  server = await fake.start({ execPort: 8861, echoPort: 8862, employees: h.STAFF });
});

test.afterAll(async () => { await server.stop(); });

test.beforeEach(async () => {
  server.state.sheet.length = 0;
  server.state.devices.length = 0;
  server.state.today = h.seededToday();
  server.state.trialEnd = null;
});

/** Sign in as a manager and open the panel — their own PIN, so no network is needed. */
async function openPanel(page) {
  await page.click('#btn-manager');
  await page.click('#manager-grid .staff-tile[data-emp="E001"]');
  for (const digit of '0420') await page.click(`.key[data-key="${digit}"]`);
  await page.waitForSelector('#screen-manager:not([hidden])');
}

/** The card's own content box: its padding box less its padding, which is what content sits in. */
async function cardBox(page) {
  return page.evaluate(() => {
    const card = document.querySelector('#screen-manager .card');
    const r = card.getBoundingClientRect();
    const cs = getComputedStyle(card);
    return { top: r.top + parseFloat(cs.paddingTop), bottom: r.bottom - parseFloat(cs.paddingBottom),
             left: r.left + parseFloat(cs.paddingLeft), right: r.right - parseFloat(cs.paddingRight) };
  });
}

/** Everything the card is meant to hold, measured where it was actually drawn. */
async function cardContents(page) {
  return page.evaluate(() => {
    const card = document.querySelector('#screen-manager .card');
    const box = card.getBoundingClientRect();
    const list = document.getElementById('manager-status');
    const first = list.firstElementChild;
    const last = list.lastElementChild;
    const details = document.getElementById('manager-details');
    const detailBox = details.getBoundingClientRect();
    const lastValue = details.querySelector('div:last-child dd').getBoundingClientRect();
    return {
      cardBottom: box.bottom,
      cardRight: box.right,
      listRight: list.getBoundingClientRect().right,
      listContentHeight: (last.offsetTop + last.offsetHeight) - first.offsetTop,
      listClientHeight: list.clientHeight,
      rowHeight: list.querySelector('dt').getBoundingClientRect().height,
      detailsBottom: detailBox.bottom,
      lastValueBottom: lastValue.bottom,
      // room left inside the card below everything it holds. The list is sized to its content
      // (flex: 0 1 auto), so its own clientHeight says nothing about spare space - this does.
      spareBelow: (box.bottom - parseFloat(getComputedStyle(card).paddingBottom)) - detailBox.bottom,
      // how much room is left between the values and the right edge of the scrolling box: an
      // overlay scrollbar is about 8-10 px wide and takes no layout space of its own
      valueGutter: Math.min(...[...list.querySelectorAll('dd')]
        .map((dd) => list.getBoundingClientRect().right - dd.getBoundingClientRect().right)),
    };
  });
}

// A trial in the last week adds the Trial row, which is the state with the most rows in it.
const withTrial = async () => { server.state.trialEnd = h.nzDayKey(-3); };

for (const height of [800, 720, 680]) {
  test(`at 1280x${height} the whole card fits, with nothing scrolled out of sight`,
    async ({ page }) => {
      await page.setViewportSize({ width: 1280, height });
      await withTrial();
      await h.connect(page, server);
      await openPanel(page);
      await expect(page.locator('#manager-status dt:text-is("Trial")')).toHaveCount(1);

      const box = await cardBox(page);
      const c = await cardContents(page);

      // the main list is not scrolled: every row is where it was laid out
      expect(c.listContentHeight, 'the rows a manager watches must not need scrolling')
        .toBeLessThanOrEqual(c.listClientHeight);
      // the Details grid, which holds App version, is inside the card
      expect(c.detailsBottom).toBeLessThanOrEqual(box.bottom + 0.5);
      expect(c.lastValueBottom).toBeLessThanOrEqual(box.bottom + 0.5);
      // and the card is inside the screen
      expect(c.cardBottom).toBeLessThanOrEqual(height);

      // App version really is on screen, not merely in the DOM
      await expect(page.locator('#manager-details dt:text-is("App version") + dd')).toBeInViewport();
      await h.shot(page, `19-manager-panel-1280x${height}`);
    });

  test(`at 1280x${height} a scrollbar could never sit on a value`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height });
    await withTrial();
    await h.connect(page, server);
    await openPanel(page);
    const c = await cardContents(page);
    // every value ends at least 12 px inside the scrolling box, so an overlay scrollbar drawn at
    // its right edge cannot cover a digit - which is exactly what happened on the emulator
    expect(c.valueGutter).toBeGreaterThanOrEqual(12);
  });
}

test('there is room left for rows a later milestone adds', async ({ page }) => {
  // The list is sized to its content, so "does it fit" and "is there room to grow" are different
  // questions: the second one is about the space left inside the card below the Details grid.
  await withTrial();
  await page.setViewportSize({ width: 1280, height: 800 });
  await h.connect(page, server);
  await openPanel(page);

  // one session, three viewports: the panel stays open and simply re-lays out, which is also what
  // happens on a real tablet when Android's bars appear or go away
  for (const [height, rows] of [[800, 3], [720, 2], [680, 1]]) {
    await page.setViewportSize({ width: 1280, height });
    const c = await cardContents(page);
    expect(c.spareBelow, `${rows} more rows should fit at 1280x${height}`)
      .toBeGreaterThanOrEqual(rows * c.rowHeight);
  }
});

test('a list with far more rows than fit scrolls inside the card, never outside it',
  async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 680 });
    await h.connect(page, server);
    await openPanel(page);

    await page.evaluate(() => {
      const list = document.getElementById('manager-status');
      for (let i = 0; i < 20; i++) {
        const dt = document.createElement('dt');
        dt.textContent = 'Extra row ' + i;
        const dd = document.createElement('dd');
        dd.textContent = 'value';
        list.appendChild(dt);
        list.appendChild(dd);
      }
    });

    const overflows = await page.evaluate(() => {
      const list = document.getElementById('manager-status');
      return list.scrollHeight > list.clientHeight;
    });
    expect(overflows).toBe(true);

    const box = await cardBox(page);
    await page.locator('#manager-status dd').last().scrollIntoViewIfNeeded();
    const last = await page.locator('#manager-status dd').last().boundingBox();
    expect(last.y + last.height).toBeLessThanOrEqual(box.bottom + 0.5);
    expect(last.y).toBeGreaterThanOrEqual(box.top - 0.5);
    // and the Details grid is still there, below the scrolling list
    await expect(page.locator('#manager-details dt:text-is("App version") + dd')).toBeVisible();
  });

test('on a phone-sized manager device the cards stack, the details go one per line, and the panel scrolls',
  async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await withTrial();
    await h.connect(page, server);
    await openPanel(page);

    const stacked = await page.evaluate(() => {
      const card = document.querySelector('#screen-manager .card').getBoundingClientRect();
      const side = document.querySelector('#screen-manager .manager-side').getBoundingClientRect();
      const grid = getComputedStyle(document.getElementById('manager-details')).gridTemplateColumns;
      return { stacked: side.top >= card.bottom - 1, columns: grid.split(' ').length };
    });
    expect(stacked.stacked).toBe(true);
    expect(stacked.columns).toBe(1);

    await page.locator('#manager-details dt:text-is("App version") + dd').scrollIntoViewIfNeeded();
    const box = await cardBox(page);
    const last = await page.locator('#manager-details div:last-child dd').boundingBox();
    expect(last.y + last.height).toBeLessThanOrEqual(box.bottom + 0.5);
    await h.shot(page, '20-manager-panel-phone');
  });

// ------------------------------------------------------------------ whose panel is it
test('the header says Manager and the shop when a manager signs in', async ({ page }) => {
  await h.connect(page, server);
  await openPanel(page);
  await expect(page.locator('#manager-role')).toHaveText('Manager');
  await expect(page.locator('#manager-shop')).toHaveText('Sunrise Café');
});

test('the header says Admin and ShiftMate when the pairing key was used', async ({ page }) => {
  await h.connect(page, server);
  await page.click('#btn-manager');
  await page.click('#use-pairing-key');
  for (const digit of server.key) await page.click(`.key[data-key="${digit}"]`);
  await page.waitForSelector('#screen-manager:not([hidden])');

  // the ShiftMate admin does not work for the shop, so the shop's name has no business here
  await expect(page.locator('#manager-role')).toHaveText('Admin');
  await expect(page.locator('#manager-shop')).toHaveText('ShiftMate');
  await h.shot(page, '23-admin-panel-header');

  // and a manager signing in afterwards gets the manager header back
  await page.click('#manager-close');
  await openPanel(page);
  await expect(page.locator('#manager-role')).toHaveText('Manager');
  await expect(page.locator('#manager-shop')).toHaveText('Sunrise Café');
});
