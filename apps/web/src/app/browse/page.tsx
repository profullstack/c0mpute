import type { Metadata, Viewport } from "next";
import BrowseApp from "./browse-app";
import "./browse.css";

export const metadata: Metadata = {
  title: "c0mpute browse: a remote browser you watch and drive, on the c0mpute network",
  description:
    "Watch and drive a remote TronBrowser running on a c0mpute node from your phone or any browser, share a watch-only live view, or drive it from code over the Chrome DevTools Protocol. $0.005 a minute from your c0mpute balance.",
  alternates: { canonical: "https://c0mpute.com/browse" },
  appleWebApp: { capable: true, title: "c0mpute browse", statusBarStyle: "black-translucent" },
};

export const viewport: Viewport = {
  themeColor: "#0a0a0b",
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
};

export default function BrowsePage() {
  return <BrowseApp />;
}
