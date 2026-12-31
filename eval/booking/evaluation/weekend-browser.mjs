import { chromium } from "playwright-core";
import assert from "node:assert/strict";
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  for (const width of [390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 920 } });
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto("http://127.0.0.1:3138/");
    await page.locator(".weekend").click();
    await page.locator("article").first().waitFor();
    assert.equal(await page.locator("article").count(), 7);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      width,
    );

    const inputs = page.locator("input");
    await inputs.last().fill("366");
    assert.match(await page.locator("#status").innerText(), /365/);
    assert.equal(await page.locator("article").count(), 0);
    await inputs.last().fill("2");
    await inputs.first().fill("0");
    assert.equal(await page.locator("article").count(), 0);
    await inputs.first().fill("15800");
    assert.equal(await page.locator("article").count(), 2);
    await inputs.nth(1).fill("4");
    assert.equal(await page.locator("article").count(), 0);
    await inputs.first().fill("19600");
    assert.equal(await page.locator("article").count(), 1);
    await page.locator("article a").click();
    await page.locator("dialog").waitFor();
    assert.match(await page.locator("dialog").innerText(), /Лесной приют/);
    assert.match(await page.locator("dialog .counter").innerText(), /4 гостя/);
    const date = (offset) =>
      new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
    await page.locator("dialog input[type=date]").first().fill(date(7));
    assert.equal(
      await page.locator("dialog input[type=date]").last().inputValue(),
      date(9),
    );
    assert.deepEqual(errors, []);
    console.log(width, "OK");
  }
} finally {
  await browser.close();
}
