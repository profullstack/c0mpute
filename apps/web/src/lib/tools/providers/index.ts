// The third-party provider modules, one file each. Adding a provider: write
// lib/tools/providers/<id>.ts (see types.ts), add it here, add a test case in
// providers.test.ts, and (OAuth only) an /api/v1/<id>/oauth/callback route.

import type { Extension, ProviderModule } from "./types";
import { airtable } from "./airtable";
import { asana } from "./asana";
import { box } from "./box";
import { capsolver } from "./capsolver";
import { clickup } from "./clickup";
import { cloudflare } from "./cloudflare";
import { confluence } from "./confluence";
import { discord } from "./discord";
import { dropbox } from "./dropbox";
import { figma } from "./figma";
import { gitlab } from "./gitlab";
import { hubspot } from "./hubspot";
import { intercom } from "./intercom";
import { jira } from "./jira";
import { linear } from "./linear";
import { linkedin } from "./linkedin";
import { mailchimp } from "./mailchimp";
import { microsoft } from "./microsoft";
import { nopecha } from "./nopecha";
import { pagerduty } from "./pagerduty";
import { salesforce } from "./salesforce";
import { sentry } from "./sentry";
import { shopify } from "./shopify";
import { supabase } from "./supabase";
import { telegram } from "./telegram";
import { todoist } from "./todoist";
import { trello } from "./trello";
import { vercel } from "./vercel";
import { x } from "./x";
import { zendesk } from "./zendesk";
import { zoom } from "./zoom";
import { githubMore } from "./github";
import { slackMore } from "./slack";
import { notionMore } from "./notion";
import { googleMore } from "./google";

/** Every module provider, alphabetical by id. */
export const MODULES = {
  airtable,
  asana,
  box,
  capsolver,
  clickup,
  cloudflare,
  confluence,
  discord,
  dropbox,
  figma,
  gitlab,
  hubspot,
  intercom,
  jira,
  linear,
  linkedin,
  mailchimp,
  microsoft,
  nopecha,
  pagerduty,
  salesforce,
  sentry,
  shopify,
  supabase,
  telegram,
  todoist,
  trello,
  vercel,
  x,
  zendesk,
  zoom,
} satisfies Record<string, ProviderModule>;

export type ModuleProviderId = keyof typeof MODULES;
export const MODULE_IDS = Object.keys(MODULES) as ModuleProviderId[];
export const moduleOf = (id: string): ProviderModule | undefined => (Object.prototype.hasOwnProperty.call(MODULES, id) ? (MODULES as Record<string, ProviderModule>)[id] : undefined);

/** Extra actions on the providers that live in lib/tools/providers.ts. */
export const EXTENSIONS: Extension[] = [githubMore, slackMore, notionMore, googleMore];
