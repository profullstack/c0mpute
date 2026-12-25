import { TASKS } from "@/lib/models/tasks";
import type { MetadataRoute } from "next";
import { listPosts } from "@/lib/blog-db";
import { SOLUTIONS, solutionPath } from "@/lib/solutions";
import { LANES } from "@/lib/market-lanes";

const BASE = "https://c0mpute.com";

const staticPages: MetadataRoute.Sitemap = [
  { url: BASE,                         priority: 1.0,  changeFrequency: "weekly"  },
  { url: `${BASE}/getting-started`,    priority: 0.9,  changeFrequency: "monthly" },
  { url: `${BASE}/protocol`,           priority: 0.9,  changeFrequency: "monthly" },
  { url: `${BASE}/solutions`,          priority: 0.9,  changeFrequency: "weekly"  },
  ...SOLUTIONS.map((s) => ({ url: `${BASE}${solutionPath(s)}`, priority: 0.9, changeFrequency: "weekly" as const })),
  { url: `${BASE}/backups`,            priority: 0.8,  changeFrequency: "monthly" },
  { url: `${BASE}/scallion`,           priority: 0.8,  changeFrequency: "monthly" },
  { url: `${BASE}/providers`,          priority: 0.9,  changeFrequency: "monthly" },
  { url: `${BASE}/agents`,             priority: 0.8,  changeFrequency: "monthly" },
  { url: `${BASE}/mcp`,                priority: 0.9,  changeFrequency: "monthly" },
  { url: `${BASE}/tools`,              priority: 0.9,  changeFrequency: "weekly"  },
  { url: `${BASE}/docs`,               priority: 0.9,  changeFrequency: "weekly"  },
  { url: `${BASE}/plugins`,            priority: 0.8,  changeFrequency: "weekly"  },
  { url: `${BASE}/chat`,               priority: 0.9,  changeFrequency: "weekly" },
  { url: `${BASE}/train`,              priority: 0.9,  changeFrequency: "weekly" },
  { url: `${BASE}/apps`,               priority: 0.9,  changeFrequency: "weekly" },
  { url: `${BASE}/capacity`,           priority: 0.8,  changeFrequency: "always" },
  { url: `${BASE}/tasks`,              priority: 0.9,  changeFrequency: "weekly" },
  { url: `${BASE}/tasks/translate`,    priority: 0.8,  changeFrequency: "weekly" },
  ...TASKS.map((t) => ({ url: `${BASE}/tasks/${t.slug}`, priority: 0.8, changeFrequency: "weekly" as const })),
  { url: `${BASE}/gallery`,            priority: 0.9,  changeFrequency: "weekly" },
  { url: `${BASE}/experts`,            priority: 0.9,  changeFrequency: "weekly" },
  { url: `${BASE}/rent`,               priority: 0.9,  changeFrequency: "weekly" },
  { url: `${BASE}/rent/shell`,         priority: 0.8,  changeFrequency: "weekly" },
  { url: `${BASE}/rent/desktop`,       priority: 0.8,  changeFrequency: "weekly" },
  { url: `${BASE}/rent/w3bs`,          priority: 0.8,  changeFrequency: "weekly" },
  { url: `${BASE}/rent/mac`,           priority: 0.8,  changeFrequency: "weekly" },
  { url: `${BASE}/rent/marketer`,      priority: 0.8,  changeFrequency: "weekly" },
  { url: `${BASE}/rent/builder`,       priority: 0.8,  changeFrequency: "weekly" },
  { url: `${BASE}/doofbox`,            priority: 0.8,  changeFrequency: "weekly" },
  { url: `${BASE}/rent/dbadmin`,       priority: 0.8,  changeFrequency: "weekly" },
  { url: `${BASE}/desktop`,            priority: 0.7,  changeFrequency: "weekly" },
  { url: `${BASE}/rent/browser`,       priority: 0.8,  changeFrequency: "weekly" },
  { url: `${BASE}/browse`,             priority: 0.7,  changeFrequency: "weekly" },
  { url: `${BASE}/advisors`,           priority: 0.9,  changeFrequency: "weekly" },
  { url: `${BASE}/advisor/finance`,    priority: 0.9,  changeFrequency: "weekly" },
  { url: `${BASE}/advisor/marketing`,  priority: 0.9,  changeFrequency: "weekly" },
  { url: `${BASE}/advisor/creator`,    priority: 0.9,  changeFrequency: "weekly" },
  { url: `${BASE}/gallery/submit`,     priority: 0.7,  changeFrequency: "monthly" },
  { url: `${BASE}/temporal`,           priority: 0.8,  changeFrequency: "monthly" },
  { url: `${BASE}/blog`,               priority: 0.8,  changeFrequency: "daily"   },
  { url: `${BASE}/status`,             priority: 0.6,  changeFrequency: "hourly"  },
  { url: `${BASE}/market`,             priority: 0.9,  changeFrequency: "hourly"  },
  ...LANES.filter((l) => !l.comingSoon).map((l) => ({ url: `${BASE}/market/${l.slug}`, priority: 0.8, changeFrequency: "daily" as const })),
  { url: `${BASE}/nodes`,              priority: 0.7,  changeFrequency: "hourly"  },
  { url: `${BASE}/leaderboard`,        priority: 0.7,  changeFrequency: "hourly"  },
  { url: `${BASE}/benchmark`,          priority: 0.8,  changeFrequency: "monthly" },
  { url: `${BASE}/benchmark/nodes`,    priority: 0.7,  changeFrequency: "hourly"  },
  { url: `${BASE}/about`,              priority: 0.7,  changeFrequency: "monthly" },
  { url: `${BASE}/pricing`,            priority: 0.8,  changeFrequency: "monthly" },
  { url: `${BASE}/models`,             priority: 0.9,  changeFrequency: "daily"   },
  { url: `${BASE}/estimates`,          priority: 0.9,  changeFrequency: "weekly" },
  { url: `${BASE}/books`,              priority: 0.7,  changeFrequency: "monthly" },
  { url: `${BASE}/book`,              priority: 0.9, changeFrequency: "monthly" },
  { url: `${BASE}/contact`,            priority: 0.5,  changeFrequency: "monthly" },
  { url: `${BASE}/terms`,              priority: 0.3,  changeFrequency: "yearly"  },
  { url: `${BASE}/privacy`,            priority: 0.3,  changeFrequency: "yearly"  },
];

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const now = new Date().toISOString();

  const posts = await listPosts(1000).catch(() => []);

  const blogPages: MetadataRoute.Sitemap = posts.map((post) => ({
    url: `${BASE}/blog/${post.slug}`,
    lastModified: post.published_at,
    priority: 0.7,
    changeFrequency: "monthly" as const,
  }));

  return [
    ...staticPages.map((p) => ({ ...p, lastModified: now })),
    ...blogPages,
  ];
}
