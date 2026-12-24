import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autostartEnabled, autostartEntry, autostartPath, desktopQuote, setAutostart, type AutostartEnv } from "../src/main/autostart";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const home = () => {
  const d = mkdtempSync(join(tmpdir(), "c0-autostart-"));
  dirs.push(d);
  return d;
};

describe("the .desktop entry", () => {
  test("plain paths are left alone, others are quoted", () => {
    expect(desktopQuote("/opt/c0mpute/c0mpute")).toBe("/opt/c0mpute/c0mpute");
    expect(desktopQuote("/home/a b/c0mpute.AppImage")).toBe('"/home/a b/c0mpute.AppImage"');
    expect(desktopQuote('/x/we"ird$`\\%')).toBe('"/x/we\\"ird\\$\\`\\\\%%"');
  });

  test("starts hidden", () => {
    const e = autostartEntry("/home/a b/c0mpute.AppImage");
    expect(e).toContain('Exec="/home/a b/c0mpute.AppImage" --hidden\n');
    expect(e.startsWith("[Desktop Entry]\nType=Application\n")).toBe(true);
  });

  test("path honours XDG_CONFIG_HOME", () => {
    expect(autostartPath("/home/a")).toBe("/home/a/.config/autostart/c0mpute-desktop.desktop");
    expect(autostartPath("/home/a", "/cfg")).toBe("/cfg/autostart/c0mpute-desktop.desktop");
  });
});

describe("setAutostart", () => {
  test("linux: writes and removes the autostart file", () => {
    const h = home();
    const env: AutostartEnv = { platform: "linux", home: h, exe: "/opt/c0mpute/c0mpute", app: { getLoginItemSettings: () => ({ openAtLogin: false }), setLoginItemSettings: () => {} } };
    expect(autostartEnabled(env)).toBe(false);
    expect(setAutostart(env, true)).toBe(true);
    expect(readFileSync(autostartPath(h), "utf8")).toContain("Exec=/opt/c0mpute/c0mpute --hidden");
    expect(setAutostart(env, false)).toBe(false);
    expect(existsSync(autostartPath(h))).toBe(false);
    expect(setAutostart(env, false)).toBe(false); // removing twice is fine
  });

  test("macOS and Windows: the login item, opened hidden", () => {
    let item: { openAtLogin: boolean; args?: string[] } = { openAtLogin: false };
    const env: AutostartEnv = { platform: "darwin", home: "/Users/a", exe: "/Applications/c0mpute.app", app: { getLoginItemSettings: () => ({ openAtLogin: item.openAtLogin }), setLoginItemSettings: (s) => (item = s) } };
    expect(setAutostart(env, true)).toBe(true);
    expect(item).toEqual({ openAtLogin: true, args: ["--hidden"] });
    expect(setAutostart({ ...env, platform: "win32" }, false)).toBe(false);
    expect(item).toEqual({ openAtLogin: false });
  });
});
