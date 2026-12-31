// The manager panel's "This tablet" card must contain its own rows.
//
// On the emulator (Pixel Tablet, landscape, 1280x800 CSS px) the App version row was drawn half
// below the bottom of the white card: the card took its height from the flex row and had no
// overflow rule, so M6-0's two extra rows ("This device is", "Connected as") pushed the last one
// outside it (Isanka, 31 Dec 2026). M6a adds a Trial row to the same card, so this is pinned at
// the exact size the tablet runs at.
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
});

/** Sign in as a manager and open the panel — their own PIN, so no network is needed. */
async function openPanel(page) {
  await page.click('#btn-manager');
  await page.click('#manager-grid .staff-tile[data-emp="E001"]');
  for (const digit of '0420') await page.click(`.key[data-key="${digit}"]`);
  await page.waitForSelector('#screen-manager:not([hidden])');
}

/** The card's own content box: its padding box less its padding, which is what rows sit in. */
async function cardBox(page) {
  return page.evaluate(() => {
    const card = document.querySelector('#screen-manager .card');
    const r = card.getBoundingClientRect();
    const cs = getComputedStyle(card);
    return { top: r.top + parseFloat(cs.paddingTop), bottom: r.bottom - parseFloat(cs.paddingBottom),
             left: r.left, right: r.right };
  });
}

test('at 1280x800 the last status row is fully inside the card', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await h.connect(page, server);
  await openPanel(page);

  // the row that was spilling: the last one in the list
  const rows = page.locator('#manager-status dt');
  await expect(rows.last()).toHaveText('App version');

  const card = await cardBox(page);
  const last = await page.locator('#manager-status dd').last().boundingBox();
  const label = await rows.last().boundingBox();

  expect(last.y + last.height).toBeLessThanOrEqual(card.bottom + 0.5);
  expect(label.y + label.height).toBeLessThanOrEqual(card.bottom + 0.5);
  expect(last.y).toBeGreaterThanOrEqual(card.top - 0.5);
  await h.shot(page, '19-manager-panel-1280x800');
});

test('at 1280x800 the whole list fits with no scrolling, with a row to spare for M6a',
  async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await h.connect(page, server);
    await openPanel(page);

    // NOT scrollHeight: it is defined as the greater of the content height and the client height,
    // so on a list that fits it just reports the box back and proves nothing. The rows' own
    // extent is the real measure. (The same trap hid behind align-content: a grid with a definite
    // height stretches its auto rows to fill it, which made every row look exactly as tall as the
    // space available.)
    const fit = await page.evaluate(() => {
      const list = document.getElementById('manager-status');
      const first = list.firstElementChild;
      const last = list.lastElementChild;
      return { contentHeight: (last.offsetTop + last.offsetHeight) - first.offsetTop,
               clientHeight: list.clientHeight,
               rowHeight: list.querySelector('dt').getBoundingClientRect().height };
    });
    expect(fit.contentHeight).toBeLessThanOrEqual(fit.clientHeight);
    // M6a adds a Trial row to this card: there has to be room for it without scrolling
    expect(fit.contentHeight + fit.rowHeight).toBeLessThanOrEqual(fit.clientHeight);
  });

test('a card with more rows than fit scrolls inside itself, never outside', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await h.connect(page, server);
  await openPanel(page);

  // ten more rows than any milestone will add, to prove the guarantee rather than today's fit
  await page.evaluate(() => {
    const list = document.getElementById('manager-status');
    for (let i = 0; i < 10; i++) {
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

  // the card still ends where it did, and nothing is drawn past it
  const card = await cardBox(page);
  const panel = await page.locator('#screen-manager .card').boundingBox();
  expect(panel.y + panel.height).toBeLessThanOrEqual(800);

  await page.locator('#manager-status dd').last().scrollIntoViewIfNeeded();
  const last = await page.locator('#manager-status dd').last().boundingBox();
  expect(last.y + last.height).toBeLessThanOrEqual(card.bottom + 0.5);
  expect(last.y).toBeGreaterThanOrEqual(card.top - 0.5);
});

test('on a phone-sized manager device the cards stack and the panel scrolls', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await h.connect(page, server);
  await openPanel(page);

  // stacked, not side by side
  const stacked = await page.evaluate(() => {
    const card = document.querySelector('#screen-manager .card').getBoundingClientRect();
    const side = document.querySelector('#screen-manager .manager-side').getBoundingClientRect();
    return side.top >= card.bottom - 1;
  });
  expect(stacked).toBe(true);

  // the list is not a scroller of its own here, and the last row is inside the card once reached
  await page.locator('#manager-status dd').last().scrollIntoViewIfNeeded();
  const card = await cardBox(page);
  const last = await page.locator('#manager-status dd').last().boundingBox();
  expect(last.y + last.height).toBeLessThanOrEqual(card.bottom + 0.5);
  await h.shot(page, '20-manager-panel-phone');
});
