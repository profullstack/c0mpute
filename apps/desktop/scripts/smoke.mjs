// Start the real app (the built bundle, under Electron) with a throwaway home
// directory, open the Fleet tab and call the main process through the preload
// bridge. Unit tests cover the logic; this covers the wiring between renderer,
// preload and main that only exists when the app is running.
//
//   node scripts/build.mjs && xvfb-run -a node scripts/smoke.mjs
//
// Needs a display (xvfb-run in CI). Touches nothing outside its temp dir: no
// account, no node, no login item of the real user.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const electron = createRequire(import.meta.url)("electron");
const home = mkdtempSync(join(tmpdir(), "c0-smoke-"));
const port = 9400 + Math.floor(Math.random() * 400);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), C0MPUTE_NO_AUTO_UPDATE: "1" };
delete env.C0MPUTE_API_KEY;
const child = spawn(electron, ["--no-sandbox", `--remote-debugging-port=${port}`, root], { env, stdio: ["ignore", "inherit", "inherit"] });
let exited = null;
child.on("exit", (code) => (exited = code));

const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

async function rendererTarget() {
  for (let i = 0; i < 150; i++) {
    if (exited !== null) throw new Error(`the app exited with ${exited} before its window opened`);
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const t = targets.find((x) => x.type === "page" && x.url.endsWith("renderer/index.html"));
      if (t) return t.webSocketDebuggerUrl;
    } catch {
      /* not listening yet */
    }
    await sleep(200);
  }
  throw new Error("the app's window did not open in 30 s");
}

function evaluate(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => reject(new Error("the renderer did not answer in 30 s")), 30_000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
    ws.onerror = () => reject(new Error("could not reach the renderer"));
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id !== 1) return;
      clearTimeout(timer);
      ws.close();
      // The page was replaced while we asked (it was still loading): nothing ran, so ask again.
      if (msg.error) reject(Object.assign(new Error(msg.error.message), { retry: true }));
      else if (msg.result?.exceptionDetails) reject(new Error(msg.result.exceptionDetails.exception?.description ?? "the renderer threw"));
      else resolve(msg.result.result.value);
    };
  });
}

const IN_RENDERER = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const err = (p) => p.then(() => null, (e) => String(e.message ?? e));
  // The debugger can attach before the page has loaded: wait for the nav and the bridge.
  const fleetTab = () => document.querySelector('#nav button[data-tab="fleet"]');
  for (let i = 0; i < 75 && !(fleetTab() && window.c0 && document.readyState === "complete"); i++) await sleep(200);
  if (!fleetTab() || !window.c0) throw new Error("the window never finished loading (readyState " + document.readyState + ", url " + location.href + ")");
  await sleep(500);
  fleetTab().click();
  for (let i = 0; i < 75 && !document.querySelector("#main").innerText.includes("Keep it running"); i++) await sleep(200);
  const text = document.querySelector("#main").innerText;
  const before = await window.c0.invoke("rules:get");
  // Only on Linux, where the entry is a file under the throwaway home; elsewhere it would be the real user's login item.
  const autostart = ${process.platform === "linux"} ? await window.c0.invoke("rules:setAutostart", true) : null;
  const saved = await window.c0.invoke("rules:set", { notOnBattery: true, schedule: { enabled: true, days: [1], from: "9:00", to: "17:00" }, idleOnly: { enabled: false, minutes: 999 } });
  const profiles = await window.c0.invoke("fleet:saveProfile", { name: "smoke", hosting: false, bogus: 1 });
  await window.c0.invoke("settings:set", { startNodeOnLaunch: true });
  const after = await window.c0.invoke("rules:get");
  return {
    text, before, autostart, saved, profiles, after,
    fleetList: await err(window.c0.invoke("fleet:list")),
    unknownChannel: await err(window.c0.invoke("nope:nothing")),
    noProfile: await err(window.c0.invoke("fleet:applyProfile", "missing", ["x"])),
  };
})()`;

try {
  let r;
  for (let i = 0; !r; i++) {
    try {
      r = await evaluate(await rendererTarget(), IN_RENDERER);
    } catch (e) {
      if (!e.retry || i >= 5) throw e;
      await sleep(1000);
    }
  }
  for (const s of ["Fleet", "Set up this machine", "Sign in", "When it shares", "Limits", "Keep it running"]) check(r.text.includes(s), `the Fleet tab shows "${s}"`);
  check(r.before.rules.notOnBattery === false && r.before.state.held === false, "rules start off and hold nothing");
  check(r.saved.rules.notOnBattery === true && r.saved.rules.schedule.from === "09:00" && r.saved.rules.idleOnly.minutes === 240, "rules:set saves cleaned rules");
  check(Array.isArray(r.profiles) && r.profiles.length === 1 && r.profiles[0].name === "smoke" && r.profiles[0].hosting === false && !("bogus" in r.profiles[0]), "fleet:saveProfile keeps a cleaned profile");
  check(r.after.startNodeOnLaunch === true, "settings:set takes startNodeOnLaunch");
  // Signed out, the fleet read must reach the main process and be refused there, not at the bridge.
  check(typeof r.fleetList === "string" && /not signed in/.test(r.fleetList) && !/blocked channel/.test(r.fleetList), `fleet:list reaches the main process (${r.fleetList})`);
  check(/blocked channel/.test(r.unknownChannel ?? ""), "an unknown channel is refused by the bridge");
  check(/no profile missing/.test(r.noProfile ?? ""), "fleet:applyProfile refuses an unknown profile");
  const settings = JSON.parse(readFileSync(join(home, ".c0mpute", "desktop.json"), "utf8"));
  check(settings.rules?.notOnBattery === true && settings.profiles?.[0]?.name === "smoke", "settings are written to desktop.json");
  if (process.platform === "linux") {
    const entry = join(home, ".config", "autostart", "c0mpute-desktop.desktop");
    check(r.autostart === true && existsSync(entry) && readFileSync(entry, "utf8").includes("--hidden"), "start at login writes the autostart entry");
  }
  check(exited === null, "the app is still running");
} catch (e) {
  check(false, e instanceof Error ? e.message : String(e));
} finally {
  child.kill("SIGTERM");
  await sleep(500);
  if (exited === null) child.kill("SIGKILL");
  rmSync(home, { recursive: true, force: true });
}
if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\ndesktop smoke passed");
