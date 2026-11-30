import type { Metadata, Viewport } from "next";
import DesktopApp from "./desktop-app";
import "./desktop.css";

export const metadata: Metadata = {
  title: "c0mpute desktop: a Linux desktop for $5/day, VNC over the network",
  description:
    "Rent a Linux desktop on a c0mpute worker for $5 a day and use it from your phone or any browser. VNC travels over the c0mpute network: no open ports, wiped when the rental ends.",
  manifest: "/desktop.webmanifest",
  alternates: { canonical: "https://c0mpute.com/desktop" },
  appleWebApp: { capable: true, title: "cloud desktop", statusBarStyle: "black-translucent" },
};

export const viewport: Viewport = {
  themeColor: "#0a0a0b",
  width: "device-width",
  initialScale: 1,
  // The desktop is pinch-zoomed by noVNC's own scaling, not by the page.
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
};

export default function DesktopPage() {
  return <DesktopApp />;
}
