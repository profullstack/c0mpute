// Open the app when you sign in to the computer, hidden in the tray.
//
// macOS and Windows have a login-items API in Electron. Linux has none: the
// XDG way is a .desktop file in ~/.config/autostart, which every desktop
// (GNOME, KDE, XFCE) honours.

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The flag a login start carries: the window stays closed, the tray shows. */
export const HIDDEN_FLAG = "--hidden";

/** Quote one argument for the Exec= line of a .desktop file. */
export function desktopQuote(arg: string): string {
  if (/^[A-Za-z0-9_\-./:=@+,]+$/.test(arg)) return arg;
  return `"${arg.replace(/([\\"`$])/g, "\\$1").replace(/%/g, "%%")}"`;
}

export function autostartEntry(exe: string): string {
  return ["[Desktop Entry]", "Type=Application", "Name=c0mpute", "Comment=Start c0mpute in the tray when you sign in", `Exec=${desktopQuote(exe)} ${HIDDEN_FLAG}`, "Terminal=false", "X-GNOME-Autostart-enabled=true", ""].join("\n");
}

export function autostartPath(home: string, xdgConfigHome?: string): string {
  return join(xdgConfigHome || join(home, ".config"), "autostart", "c0mpute-desktop.desktop");
}

export interface LoginItemApi {
  getLoginItemSettings(): { openAtLogin: boolean };
  setLoginItemSettings(s: { openAtLogin: boolean; args?: string[] }): void;
}

export interface AutostartEnv {
  platform: NodeJS.Platform;
  home: string;
  xdgConfigHome?: string;
  /** What to launch: the AppImage path when there is one (the mounted binary's path changes each run), else the executable. */
  exe: string;
  app: LoginItemApi;
}

export function autostartEnabled(env: AutostartEnv): boolean {
  if (env.platform === "linux") return existsSync(autostartPath(env.home, env.xdgConfigHome));
  return env.app.getLoginItemSettings().openAtLogin;
}

export function setAutostart(env: AutostartEnv, on: boolean): boolean {
  if (env.platform === "linux") {
    const path = autostartPath(env.home, env.xdgConfigHome);
    if (on) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, autostartEntry(env.exe), { mode: 0o644 });
    } else {
      rmSync(path, { force: true });
    }
  } else {
    env.app.setLoginItemSettings(on ? { openAtLogin: true, args: [HIDDEN_FLAG] } : { openAtLogin: false });
  }
  return autostartEnabled(env);
}
