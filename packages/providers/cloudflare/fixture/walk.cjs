const assert = require("node:assert/strict");
const { chromium } = require("./.deps/node_modules/playwright");
const fs = require("node:fs");
const mode = process.argv[2];
const initial = "Juniper Kites";
const changed = "Juniper Kites East";
const marker = ".state/only-a";
const origin = "http://127.0.0.1:" + process.env.BASE_PORT;

async function run() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(12000);
    await page.goto(origin + "/enterprise");
    assert.equal(page.url(), origin + "/");
    await page.getByLabel("Email").fill("owner@example.invalid");
    await page.getByLabel("Password").fill("synthetic-only");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(origin + "/enterprise");
    const field = page.getByLabel("Enterprise");
    const save = async (value) => {
      await field.fill(value);
      const response = page.waitForResponse(r => r.url() === origin + "/enterprise" &&
        r.request().method() === "POST");
      await page.getByRole("button", { name: "Save" }).click();
      assert.equal((await response).status(), 303);
      await page.reload();
      assert.equal(await field.inputValue(), value);
    };
    assert.equal(await field.inputValue(), mode === "restore" ? changed : initial);
    assert.equal(fs.existsSync(marker), mode === "restore");
    if (mode === "walk" || mode === "mutate") await save(changed);
    if (mode === "mutate") fs.writeFileSync(marker, changed, { flag: "wx" });
    if (mode === "walk" || mode === "restore") await save(initial);
    if (mode === "restore") fs.unlinkSync(marker);
    console.log(JSON.stringify({ mode, ok: true }));
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
