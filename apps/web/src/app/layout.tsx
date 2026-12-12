import PwaRegistration from "./PwaRegistration";
import type { Metadata, Viewport } from "next";
import "./globals.css";
import Script from "next/script";
import { Footer } from "@profullstack/footer/react";
import { WebMcpProvider } from "@/components/webmcp-provider";
import { SiteNav } from "@/components/site-nav";
import { BookStrip } from "@/components/book-strip";
import { BookToast } from "@/components/book-toast";

const SITE = "https://c0mpute.com";
const DESCRIPTION =
  "The open compute network. Run jobs anywhere, sell unused compute, pay only for verified work. CPUs, GPUs, storage and bandwidth from PCs to data centers, through one open protocol — for humans and AI agents.";

// Static pages re-render hourly so they pick up the shared footer template
// without waiting for a redeploy.
export const revalidate = 3600;

export const metadata: Metadata = {
  metadataBase: new URL(SITE),
  title: "c0mpute — the open compute network",
  description: DESCRIPTION,
  manifest: "/manifest.json",
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "48x48" },
      { url: "/icon.svg", type: "image/svg+xml" },
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180" }],
  },
  appleWebApp: { capable: true, statusBarStyle: "default", title: "c0mpute" },
  openGraph: {
    type: "website",
    siteName: "c0mpute",
    title: "c0mpute — the open compute network",
    description: DESCRIPTION,
    url: SITE,
  },
  twitter: {
    card: "summary_large_image",
    title: "c0mpute — the open compute network",
    description: DESCRIPTION,
  },
  alternates: { canonical: SITE },
};

export const viewport: Viewport = {
  themeColor: "#0a0a0b",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <head>
        {/* @profullstack/webmcp: site_info and open_page, beside the c0mpute_*
            tools WebMcpProvider registers. /api/mcp takes bearer keys only, so
            it is not bridged. */}
        <script
          type="module"
          data-webmcp=""
          src="https://cdn.jsdelivr.net/npm/@profullstack/webmcp@0/src/embed.js"
          data-pages={JSON.stringify({
            chat: "/chat",
            gallery: "/gallery",
            market: "/market",
            nodes: "/nodes",
            apps: "/apps",
            plugins: "/plugins",
            pricing: "/pricing",
            models: "/models",
            docs: "/docs",
            status: "/status",
          })}
        />
      </head>
      <body className="min-h-screen flex flex-col">
        <PwaRegistration />
        <WebMcpProvider />
        <header className="border-b border-[var(--color-rule)]">
          <SiteNav />
        </header>

        <main className="flex-1">{children}</main>

        {/* Our own free-book signup, just above the footer (not in it, and not an ad unit). */}
        <BookStrip />
        {/* Once per edition: announces the updated book (c0mpute.com/book). */}
        <BookToast />

        {/* The shared template carries the site links, webring, and copyright. */}
        <div className="text-xs text-[var(--color-dim)] [&_a]:!border-0">
          <Footer
            site="https://c0mpute.com/"
            tagline="MIT licensed"
            links={[
              { label: "Gallery", href: "/gallery" },
              { label: "Blog", href: "/blog" },
              { label: "About", href: "/about" },
              { label: "Contact", href: "/contact" },
              { label: "Market", href: "/market" },
              { label: "Pricing", href: "/pricing" },
              { label: "Models", href: "/models" },
              { label: "Terms", href: "/terms" },
              { label: "Privacy", href: "/privacy" },
              { label: "GitHub", href: "https://github.com/profullstack/c0mpute", rel: "noopener noreferrer" },
            ]}
          />
        </div>
              <Script data-site="130ff3f6-f531-4f4b-b732-73a3f0d072b1" src="https://crawlproof.com/stats.js" strategy="afterInteractive" />
              <script
                type="application/ld+json"
                dangerouslySetInnerHTML={{
                  __html: JSON.stringify([
                    {
                      "@context": "https://schema.org",
                      "@type": "Organization",
                      name: "c0mpute",
                      url: "https://c0mpute.com",
                      description: DESCRIPTION,
                      license: "https://opensource.org/licenses/MIT",
                      sameAs: ["https://github.com/profullstack/c0mpute"],
                    },
                    {
                      "@context": "https://schema.org",
                      "@type": "SoftwareApplication",
                      name: "c0mpute",
                      applicationCategory: "DeveloperApplication",
                      operatingSystem: "Linux, macOS",
                      downloadUrl: "https://c0mpute.com/install.sh",
                      softwareVersion: "0.2.0",
                      license: "https://opensource.org/licenses/MIT",
                      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
                      description: DESCRIPTION,
                      url: "https://c0mpute.com",
                    },
                  ]),
                }}
              />
      </body>
    </html>
  );
}
