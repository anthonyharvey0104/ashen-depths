#!/usr/bin/env node
"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { chromium } = require("playwright-core");

const ROOT = path.resolve(__dirname, "..");
const PORT = Number(process.env.AD_TEST_PORT || 8766);
const CHROME = process.env.CHROME_PATH || "/usr/local/bin/google-chrome";
const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

let passed = 0;
let failed = 0;
const failures = [];

function assert(cond, msg) {
  if (cond) {
    passed++;
    console.log("  ok  " + msg);
  } else {
    failed++;
    failures.push(msg);
    console.log("  FAIL  " + msg);
  }
}

function startServer() {
  return new Promise((resolve, reject) => {
    const mime = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".json": "application/json",
      ".webmanifest": "application/manifest+json",
      ".png": "image/png",
      ".webp": "image/webp",
      ".mp3": "audio/mpeg",
    };
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
      const rel = urlPath === "/" ? "/index.html" : urlPath;
      const file = path.normalize(path.join(ROOT, rel));
      if (!file.startsWith(ROOT)) {
        res.writeHead(403);
        res.end();
        return;
      }
      fs.readFile(file, (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        res.writeHead(200, { "Content-Type": mime[path.extname(file)] || "application/octet-stream" });
        res.end(data);
      });
    });
    server.listen(PORT, "127.0.0.1", () => resolve(server));
    server.on("error", reject);
  });
}

async function waitForGame(page) {
  await page.waitForFunction(
    () => window.__AD64 && window.__AD_GUARD && window.__AD_GUARD.status === "ok",
    { timeout: 30000 }
  );
  await page.waitForFunction(
    () => document.getElementById("loading") && document.getElementById("loading").style.display === "none",
    { timeout: 30000 }
  );
}

async function waitIdle(page) {
  await page.waitForFunction(() => window.__AD64 && !window.__AD64.state().animating, { timeout: 8000 });
}

async function typeLetters(page, selector) {
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const failedLetters = [];
  for (const ch of letters) {
    await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      el.value = "";
      el.focus();
    }, selector);
    await page.keyboard.type(ch);
    const got = await page.inputValue(selector);
    if (got.toLowerCase() !== ch) failedLetters.push(ch + "=>" + JSON.stringify(got));
  }
  return failedLetters;
}

async function withPage(browser, opts, fn) {
  const context = await browser.newContext(opts);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e.message || e)));
  try {
    await fn(page, errors);
  } finally {
    await context.close();
  }
}

async function testNameEntry(browser) {
  console.log("\ncharacter name entry keyboard");
  await withPage(
    browser,
    {
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      userAgent: IPHONE_UA,
    },
    async (page) => {
      await page.goto("http://127.0.0.1:" + PORT + "/ashen-depths-64.html?test", { waitUntil: "domcontentloaded" });
      await waitForGame(page);

      await page.click("#b-new");
      await page.waitForSelector("#ov-hero-create.show");
      await page.click("#hero-name");
      const titleFailed = await typeLetters(page, "#hero-name");
      assert(titleFailed.length === 0, "title New Game accepts every letter a-z (failed: " + titleFailed.join(", ") + ")");

      await page.evaluate(() => {
        const el = document.getElementById("hero-name");
        el.value = "";
        el.focus();
      });
      await page.keyboard.type("Morgan Quinn");
      assert((await page.inputValue("#hero-name")) === "Morgan Quinn", "title New Game types a full name including M");

      const mutedBefore = await page.evaluate(() => window.__AD64.audio().muted);
      await page.evaluate(() => {
        const el = document.getElementById("hero-name");
        el.value = "";
        el.focus();
      });
      await page.keyboard.type("m");
      const mutedAfter = await page.evaluate(() => window.__AD64.audio().muted);
      assert((await page.inputValue("#hero-name")) === "m", "typing m inserts the letter");
      assert(mutedAfter === mutedBefore, "typing m in the name field does not toggle mute");

      await page.evaluate(() => window.__AD64.cancelHeroCreate());
      await page.evaluate(() => window.__AD64.startNew({ name: "Tester", portraitId: "portrait_01" }));
      await page.waitForFunction(() => window.__AD64.state().mode === "play");
      await page.evaluate(() => window.__AD64.openHeroCreate({ afterRetire: true }));
      await page.waitForSelector("#ov-hero-create.show");
      const playFailed = await typeLetters(page, "#hero-name");
      assert(playFailed.length === 0, "after-retire name entry accepts every letter a-z (failed: " + playFailed.join(", ") + ")");

      await page.evaluate(() => {
        const el = document.getElementById("hero-name");
        el.value = "";
        el.focus();
      });
      await page.keyboard.type("Wanderer");
      assert((await page.inputValue("#hero-name")) === "Wanderer", "after-retire name entry types hotkey letters such as W/A/S/D");
      const mode = await page.evaluate(() => window.__AD64.state().mode);
      assert(mode === "play", "typing a name after retire does not pause or leave play mode via hotkeys");
    }
  );
}

async function placeFoeAhead(page, dist) {
  return page.evaluate((d) => {
    const api = window.__AD64;
    api.enterDungeon("morgana");
    api.clearMonsters();
    const st = api.state();
    const facing = st.player.facing;
    const dirs = [
      { x: 1, y: 0 },
      { x: 0, y: 1 },
      { x: -1, y: 0 },
      { x: 0, y: -1 },
    ];
    const dir = dirs[facing];
    const spawned = api.spawnInSight("goblin", d) || api.spawnInSight("skel", d) || api.spawnInSight("slime", d);
    if (!spawned) {
      // Fall back: walk candidates already handled by spawnInSight; try any wave1 type.
      const types = api.wave1Types ? api.wave1Types() : [];
      for (const t of types) {
        const s = api.spawnInSight(t, d);
        if (s) return { spawned: s, facing, player: api.state().player };
      }
      return { spawned: null, facing, player: api.state().player };
    }
    // Face the spawned foe if it is not already straight ahead.
    const p = api.state().player;
    const dx = spawned.x - p.x;
    const dy = spawned.y - p.y;
    let face = facing;
    if (dx === d && dy === 0) face = 0;
    else if (dx === 0 && dy === d) face = 1;
    else if (dx === -d && dy === 0) face = 2;
    else if (dx === 0 && dy === -d) face = 3;
    api.face(face);
    return { spawned, facing: face, player: api.state().player, dir };
  }, dist);
}

async function foeHp(page) {
  return page.evaluate(() => {
    const look = window.__AD64.look();
    const foes = look.foes || [];
    return foes.length ? foes[0].hp : null;
  });
}

async function testMeleeBow(browser) {
  console.log("\nmelee / bow toggle");
  await withPage(
    browser,
    {
      viewport: { width: 1280, height: 800 },
    },
    async (page) => {
      await page.goto("http://127.0.0.1:" + PORT + "/ashen-depths-64.html?test", { waitUntil: "domcontentloaded" });
      await waitForGame(page);
      await page.evaluate(() => window.__AD64.startNew({ name: "Archer", portraitId: "portrait_01" }));
      await page.waitForFunction(() => window.__AD64.state().mode === "play");

      let combat = await page.evaluate(() => window.__AD64.combat());
      assert(combat.mode === "melee", "new game starts in melee mode");
      assert(combat.bow === false, "new game has no bow equipped");

      await page.evaluate(() => window.__AD64.setCombatMode("bow"));
      combat = await page.evaluate(() => window.__AD64.combat());
      assert(combat.mode === "melee", "cannot switch to bow when no bow is equipped");
      const noBowMsg = await page.evaluate(() => window.__AD64.lastMsg());
      assert(/no bow/i.test(noBowMsg), "missing bow is reported instead of switching (got: " + noBowMsg + ")");

      await page.evaluate(() => window.__AD64.giveBow());
      combat = await page.evaluate(() => window.__AD64.combat());
      assert(combat.bow === true, "bow can be placed in the permanent Bow slot");
      assert(combat.mode === "melee", "equipping a bow does not auto-switch Attack to bow fire");

      const placed = await placeFoeAhead(page, 3);
      assert(!!placed.spawned, "spawned a foe three tiles ahead for the bow test");
      await waitIdle(page);

      const hpBeforeMelee = await foeHp(page);
      await page.evaluate(() => window.__AD64.tryAttack());
      await waitIdle(page);
      const hpAfterMelee = await foeHp(page);
      const meleeMsg = await page.evaluate(() => window.__AD64.lastMsg());
      combat = await page.evaluate(() => window.__AD64.combat());
      assert(combat.mode === "melee", "Attack stays in melee mode unless the player switches");
      assert(hpAfterMelee === hpBeforeMelee, "melee Attack does not auto-fire the bow at a distant foe (hp " + hpBeforeMelee + " -> " + hpAfterMelee + ")");
      assert(!/arrow/i.test(meleeMsg), "melee Attack against a distant foe does not shoot an arrow (msg: " + meleeMsg + ")");

      await page.keyboard.press("b");
      combat = await page.evaluate(() => window.__AD64.combat());
      assert(combat.mode === "bow", "keyboard B switches to bow mode");

      const hpBeforeBow = await foeHp(page);
      await page.evaluate(() => window.__AD64.tryAttack());
      await waitIdle(page);
      await page.waitForTimeout(400);
      const hpAfterBow = await foeHp(page);
      assert(hpAfterBow < hpBeforeBow, "bow-mode Attack shoots the distant foe (hp " + hpBeforeBow + " -> " + hpAfterBow + ")");

      await page.keyboard.press("b");
      combat = await page.evaluate(() => window.__AD64.combat());
      assert(combat.mode === "melee", "keyboard B switches back to melee");

      const save = await page.evaluate(() => {
        window.__AD64.saveGame();
        return JSON.parse(window.__AD64.saveKeys().v3);
      });
      assert(save.v === 3, "save files remain v3");
      assert(save.p && save.p.equip && "bow" in save.p.equip, "v3 save still has the permanent Bow slot");
    }
  );
}

async function testLandscapeHud(browser) {
  console.log("\nlandscape touch HUD");
  await withPage(
    browser,
    {
      viewport: { width: 844, height: 390 },
      isMobile: true,
      hasTouch: true,
      userAgent: IPHONE_UA,
    },
    async (page) => {
      await page.goto("http://127.0.0.1:" + PORT + "/ashen-depths-64.html?test", { waitUntil: "domcontentloaded" });
      await waitForGame(page);
      await page.evaluate(() => window.__AD64.startNew({ name: "Scout", portraitId: "portrait_01" }));
      await page.waitForFunction(() => window.__AD64.state().mode === "play");
      await page.evaluate(() => window.__AD64.giveBow());
      await page.waitForTimeout(200);

      const layout = await page.evaluate(() => {
        const ui = document.getElementById("touch-ui");
        const pad = document.getElementById("move-pad").getBoundingClientRect();
        const actions = document.getElementById("actions").getBoundingClientRect();
        const modeBtn = document.getElementById("btn-mode").getBoundingClientRect();
        const atk = document.getElementById("btn-atk").getBoundingClientRect();
        return {
          hidden: ui.classList.contains("hidden"),
          landscape: ui.classList.contains("landscape"),
          touch: window.__AD64.state().touch,
          landState: window.__AD64.state().landscape,
          padBottom: pad.bottom,
          actionsBottom: actions.bottom,
          modeVisible: modeBtn.width > 0 && modeBtn.height > 0,
          modeText: document.getElementById("btn-mode").textContent,
          atkText: document.getElementById("btn-atk").textContent,
          vh: window.innerHeight,
          modeBtn,
        };
      });
      assert(layout.touch && layout.landscape && !layout.hidden, "landscape play shows the touch HUD");
      assert(layout.padBottom > layout.vh * 0.7, "landscape move pad sits toward the bottom (bottom=" + layout.padBottom.toFixed(1) + ", vh=" + layout.vh + ")");
      assert(layout.actionsBottom > layout.vh * 0.7, "landscape action buttons sit toward the bottom (bottom=" + layout.actionsBottom.toFixed(1) + ")");
      assert(layout.padBottom <= layout.vh + 1, "landscape move pad is not clipped below the screen");
      assert(layout.actionsBottom <= layout.vh + 1, "landscape action buttons are not clipped below the screen");
      assert(layout.modeVisible, "melee/bow switch button is visible in landscape");
      assert(layout.modeText === "MELEE", "switch button shows MELEE while melee is active");
      assert(layout.atkText === "ATTACK", "Attack button reads ATTACK in melee mode");

      await page.evaluate(() => window.__AD64.setCombatMode("bow"));
      const bowUi = await page.evaluate(() => window.__AD64.combat());
      assert(bowUi.ui.modeBtn === "BOW" && bowUi.ui.atk === "SHOOT", "switch button and Attack label show bow mode");
    }
  );
}

async function testPortraitHud(browser) {
  console.log("\nportrait touch HUD");
  await withPage(
    browser,
    {
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      userAgent: IPHONE_UA,
    },
    async (page) => {
      await page.goto("http://127.0.0.1:" + PORT + "/ashen-depths-64.html?test", { waitUntil: "domcontentloaded" });
      await waitForGame(page);
      await page.evaluate(() => window.__AD64.startNew({ name: "Scout", portraitId: "portrait_01" }));
      await page.waitForFunction(() => window.__AD64.state().mode === "play");
      const layout = await page.evaluate(() => {
        const ui = document.getElementById("touch-ui");
        const r = ui.getBoundingClientRect();
        const modeBtn = document.getElementById("btn-mode").getBoundingClientRect();
        return {
          hidden: ui.classList.contains("hidden"),
          landscape: ui.classList.contains("landscape"),
          bottom: r.bottom,
          vh: window.innerHeight,
          modeVisible: modeBtn.width > 20 && modeBtn.height > 20,
        };
      });
      assert(!layout.hidden && !layout.landscape, "portrait play shows the stacked touch HUD");
      assert(Math.abs(layout.bottom - layout.vh) < 2, "portrait touch HUD stays pinned to the bottom");
      assert(layout.modeVisible, "melee/bow switch button is visible in portrait");
    }
  );
}

(async () => {
  if (!fs.existsSync(CHROME)) {
    console.error("Chrome not found at " + CHROME);
    process.exit(1);
  }
  const server = await startServer();
  const browser = await chromium.launch({
    executablePath: CHROME,
    args: ["--no-sandbox", "--disable-gpu"],
  });
  try {
    await testNameEntry(browser);
    await testMeleeBow(browser);
    await testLandscapeHud(browser);
    await testPortraitHud(browser);
  } catch (err) {
    failed++;
    failures.push(String(err && err.stack || err));
    console.error(err);
  } finally {
    await browser.close();
    server.close();
  }
  console.log("\n" + passed + " passed, " + failed + " failed");
  if (failed) {
    failures.forEach((f) => console.log(" - " + f));
    process.exit(1);
  }
})();
