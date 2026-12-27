import { expect, test, type Page } from "@playwright/test";
import { answerOf, keptPlaces } from "../../tests/places/replay";
import { PlayRecorder } from "./recorder";

// Plays whole matches on Easy the way a new player does: starts Midtown, turns toward the nearest car on the
// radar, drives at it and holds fire until the match ends, then goes again.

const STEP_MS = 60;
/**
 * A match ends by its own clock, after five minutes at the latest. Where the scene is drawn in software that clock can run at
 * two thirds of real time, so the player waits for as long as it runs. A clock that stands still means a match that never ends.
 */
const CLOCK_STOPPED_MS = 45_000;
/** Off the nose by less than this (radians), the car is on its target. */
const ON_TARGET = 0.12;
const FULL_LOCK = 0.7;
/** This long without moving, the car is against a wall and backs out. */
const STUCK_MS = 1500;
const BACK_OUT_MS = 1200;

type Drive = (steer: number, gas: 1 | -1) => Promise<void>;

async function keys(page: Page): Promise<Drive> {
  const held = new Set<string>();
  await page.keyboard.down("Space");
  return async (steer, gas) => {
    const wanted = new Set<string>([gas > 0 ? "ArrowUp" : "ArrowDown"]);
    if (steer !== 0) wanted.add(steer < 0 ? "ArrowLeft" : "ArrowRight");
    for (const key of [...held]) if (!wanted.has(key)) { await page.keyboard.up(key); held.delete(key); }
    for (const key of wanted) if (!held.has(key)) { await page.keyboard.down(key); held.add(key); }
  };
}

/** Left thumb on the steering pad, right thumb on Fire. */
async function thumbs(page: Page): Promise<Drive> {
  await page.locator(".drive-stage").scrollIntoViewIfNeeded();
  const pad = (await page.locator(".steer-pad").boundingBox())!;
  const fire = (await page.locator(".action-fire").boundingBox())!;
  const client = await page.context().newCDPSession(page);
  const left = { id: 1, x: pad.x + pad.width / 2, y: pad.y + pad.height / 2 };
  const right = { id: 2, x: fire.x + fire.width / 2, y: fire.y + fire.height / 2 };
  const height = page.viewportSize()!.height;
  for (const [name, thumb] of [["the steering pad", left], ["Fire", right]] as const) {
    if (thumb.y < 0 || thumb.y > height) throw new Error(`${name} is not on the screen`);
  }
  await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [left] });
  await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [left, right] });
  return async (steer, gas) => {
    const at = { ...left, x: left.x + steer * 84, y: left.y + (gas < 0 ? 90 : 0) };
    await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [at, right] });
  };
}

/** What the player reads off the screen: the nearest car on the radar, the speed, and whether the match is over. */
const look = (page: Page) =>
  page.evaluate(() => {
    const stats = [...document.querySelectorAll(".hud-stats > span")].map((stat) => stat.textContent).join("\n");
    // Most cars are dots. The Rammer is a diamond and the Minelayer a square, so their place is the middle of the shape.
    // A missile is a dot too, but nothing to drive at.
    const cars = [...document.querySelectorAll<SVGGraphicsElement>(".radar circle[cx]:not(.radar-missile), .radar polygon[aria-label], .radar rect[aria-label]")].map((car) => {
      const box = car.getBBox();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
    cars.sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y));
    return {
      clock: document.querySelector(".hud-clock")?.textContent ?? "",
      over: document.querySelector(".results") !== null,
      speed: Number(/(\d+) km\/h/.exec(stats)?.[1] ?? 0),
      botsLeft: /Bots left (\d+\/\d+)/.exec(stats)?.[1] ?? "unknown",
      health: document.querySelector(".hud-value")?.textContent ?? "unknown",
      nearest: cars[0] ? Math.atan2(cars[0].x, -cars[0].y) : null,
    };
  });

/** Drives and fires until the match is over, or until `longest` milliseconds have gone by when that is given. */
async function fight(page: Page, recorder: PlayRecorder, drive: Drive, longest = Infinity, at = ""): Promise<{ seconds: number; health: string; botsLeft: string }> {
  const startedAt = Date.now();
  let movedAt = startedAt;
  let backUntil = 0;
  let clock = "";
  let clockAt = startedAt;
  let botsLeft = "";
  let pictures = 0;
  for (;;) {
    const seen = await look(page);
    const now = Date.now();
    const seconds = Math.round((now - startedAt) / 1000);
    if (seen.botsLeft !== botsLeft) recorder.saw(`bots left: ${seen.botsLeft}, own health: ${seen.health}`);
    botsLeft = seen.botsLeft;
    if (seen.over || now - startedAt > longest) return { seconds, health: seen.health, botsLeft };
    if (seen.clock !== clock) { clock = seen.clock; clockAt = now; }
    if (now - clockAt > CLOCK_STOPPED_MS) throw new Error(`the match's clock stood still at ${clock || "no time at all"}`);
    if (pictures < 2 && seconds >= [5, 20][pictures]!) {
      pictures++;
      await recorder.shot(`${at}the match after ${seconds} seconds`);
    }
    if (seen.speed > 4) movedAt = now;
    if (now - movedAt > STUCK_MS) { backUntil = now + BACK_OUT_MS; movedAt = now + BACK_OUT_MS; }
    const off = seen.nearest ?? 0;
    const steer = Math.abs(off) < ON_TARGET ? 0 : Math.max(-1, Math.min(1, off / FULL_LOCK));
    await drive(now < backUntil ? -steer : steer, now < backUntil ? -1 : 1);
    await page.waitForTimeout(STEP_MS);
  }
}

/** Move two fingers apart in the middle of the screen, and say how much larger the page is then. Larger than 1 can leave Play off the screen. */
async function spread(page: Page): Promise<number> {
  const { width, height } = page.viewportSize()!;
  const session = await page.context().newCDPSession(page);
  const fingers = (type: "touchStart" | "touchMove" | "touchEnd", apart?: number) => session.send("Input.dispatchTouchEvent", {
    type, touchPoints: apart === undefined ? [] : [-1, 1].map((side, id) => ({ x: width / 2, y: height / 2 + side * apart, id })),
  });
  await fingers("touchStart", 10);
  for (let apart = 15; apart <= 100; apart += 5) await fingers("touchMove", apart);
  await fingers("touchEnd");
  await page.waitForTimeout(500);
  return page.evaluate(() => Math.round(100 * visualViewport!.scale) / 100);
}

const PHONE = { hasTouch: true, isMobile: true };
for (const player of [
  { name: "phone upright, touch", device: { ...PHONE, viewport: { width: 390, height: 844 } }, hands: thumbs },
  { name: "phone on its side, touch", device: { ...PHONE, viewport: { width: 844, height: 390 } }, hands: thumbs },
  // A small window, because the scene is drawn in software here and a large one leaves few frames to drive by
  { name: "computer, keyboard", device: { viewport: { width: 960, height: 640 } }, hands: keys },
]) {
  test.describe(player.name, () => {
    test.use(player.device);

    test("plays a match to the end, and goes again", async ({ page }) => {
      const recorder = await PlayRecorder.start(page, player.name);
      // Map tiles and place names come from free public servers, which are not there for a machine to play on.
      // Without them the game offers Midtown, which is in the build.
      await page.route((url) => url.hostname !== "127.0.0.1", (route) => route.abort("blockedbyclient"));
      const facts: Record<string, string | number | boolean> = { "the map servers": "kept out by this player, so an empty map is no fault" };
      let outcome = "could not start a match";
      let finished = false;
      try {
        await page.goto("/");
        const play = page.locator("button.play");
        await play.waitFor();
        await page.waitForTimeout(1500);
        await recorder.shot("the start screen");
        facts["Play is in view without scrolling"] = await play.evaluate((button) => button.getBoundingClientRect().bottom <= window.innerHeight);
        facts["pixels the start screen is wider than the window"] = (await page.evaluate(() => document.documentElement.scrollWidth)) - page.viewportSize()!.width;
        if (player.hands === thumbs) facts["times larger the page is after two fingers move apart on it"] = await spread(page);
        await play.click();
        const stage = page.locator(".drive-stage");
        const pinned = page.getByRole("button", { name: /^Play pinned/ });
        await stage.or(pinned).first().waitFor({ timeout: 60_000 });
        if (await pinned.isVisible()) {
          await recorder.shot("no map to load");
          await pinned.click();
          await stage.waitFor();
        }
        recorder.saw("the match began");
        outcome = "started a match and did not get to its end";
        await page.waitForTimeout(1000);
        const box = (await stage.boundingBox())!;
        const { height } = page.viewportSize()!;
        facts["share of the arena in view at the start"] = `${Math.round((100 * Math.max(0, Math.min(height, box.y + box.height) - Math.max(0, box.y))) / box.height)}%`;
        await recorder.shot("the match as it starts");

        const drive = await player.hands(page);
        const end = await fight(page, recorder, drive);
        const verdict = (await page.locator(".results > p").first().textContent()) ?? "no result";
        facts["seconds the match lasted"] = end.seconds;
        facts["bots left"] = end.botsLeft;
        facts["own health at the end"] = end.health;
        await page.waitForTimeout(1000);
        await recorder.shot("the result");

        await page.locator(".results-actions button", { hasText: "Restart" }).click();
        await page.locator(".results").waitFor({ state: "detached" });
        recorder.saw("the next match began");
        await page.waitForTimeout(1000);
        await recorder.shot("the next match");
        outcome = `played a match to the end: ${verdict}`;
        finished = true;
      } catch (error) {
        recorder.saw(`stopped: ${String(error).split("\n")[0]}`);
        await recorder.shot("where it stopped").catch(() => {});
      } finally {
        const session = await recorder.finish({ outcome, finished, facts });
        // Everything else is written down for the fleet to judge. Only a game that can't be played fails.
        expect(session.crashes, "uncaught errors").toEqual([]);
        expect(session.finished, session.outcome).toBe(true);
      }
    });
  });
}

const DRIVE_MS = 25_000;
test.describe("computer, four real places", () => {
  test.use({ viewport: { width: 960, height: 640 } });

  test("starts a match at each of them and drives", async ({ page }) => {
    const recorder = await PlayRecorder.start(page, "computer, four real places");
    const places = keptPlaces();
    const facts: Record<string, string | number | boolean> = { "the map servers": "kept out by this player. It hands the game answers that they gave earlier, so the world map stays empty and that is no fault" };
    let place = places[0]!;
    // Nothing leaves this machine. What was not kept, such as the world map on the start screen, is not there.
    await page.route((url) => url.hostname !== "127.0.0.1", (route) => {
      const answer = answerOf(place, route.request().url(), route.request().headers().range ?? null);
      return answer ? route.fulfill({ status: answer.status, contentType: answer.type, body: answer.body, headers: { "access-control-allow-origin": "*" } }) : route.abort("blockedbyclient");
    });
    let played = 0;
    try {
      for (place of places) {
        recorder.saw(`went to ${place.name}`);
        // A friend's challenge opens the game at its place.
        const link = new URLSearchParams({ challenge: "1", place: place.name, lat: String(place.center.lat), lon: String(place.center.lon), car: "switchback", level: "easy", t: "6000" });
        await page.goto(`/?${link.toString()}`);
        const pressed = Date.now();
        await page.getByRole("button", { name: "Accept" }).click();
        await page.locator(".drive-stage").waitFor({ timeout: 60_000 });
        facts[`${place.name}: seconds until the match began`] = Math.round((Date.now() - pressed) / 1000);
        await recorder.shot(`${place.name}, the match as it starts`);
        const drive = await keys(page);
        const end = await fight(page, recorder, drive, DRIVE_MS, `${place.name}, `);
        facts[`${place.name}: own health at the end`] = end.health;
        await drive(0, 1);
        played += 1;
      }
    } catch (error) {
      recorder.saw(`stopped at ${place.name}: ${String(error).split("\n")[0]}`);
      await recorder.shot(`where it stopped, ${place.name}`).catch(() => {});
    } finally {
      const finished = played === places.length;
      const session = await recorder.finish({ outcome: `drove at ${played} of ${places.length} real places`, finished, facts });
      expect(session.crashes, "uncaught errors").toEqual([]);
      expect(session.finished, session.outcome).toBe(true);
    }
  });
});
