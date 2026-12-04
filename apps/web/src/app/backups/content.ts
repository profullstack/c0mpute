/**
 * Copy for /backups. Kept apart from the page so content.test.ts can hold it to
 * the rules: every claim about another company is a quote from its own policy
 * page with the URL and the date it was read; no em dashes; commands exist in
 * the c0mpute CLI (node/crates/c0mpute-cli/src/storage.rs) and docs/private-storage.md.
 */

export const POLICY_URL = "https://www.backblaze.com/company/policy/privacy";
export const POLICY_CHECKED = "2026-12-04";
/** Verbatim from the policy above, section "What We Sell to Third Parties or Share with Third Parties ...". */
export const POLICY_QUOTE =
  "We have sold or shared with third parties for cross-context behavioral advertising (e.g., targeted advertising) the following categories of personal information to advertising networks and analytics providers in the preceding 12 months: Identifiers; Internet or Other Similar Network Activity; Commercial Information; Geolocation Data.";
export const POLICY_SCOPE_NOTE =
  "This disclosure concerns personal information. It does not itself say that stored file contents were sold.";
export const CEO_UPDATE_URL =
  "https://www.reddit.com/r/backblaze/comments/1ybmz4f/an_update_on_customer_privacy_from_gleb_backblaze/";
export const CEO_UPDATE_NOTE =
  "On December 3, 2026, Backblaze CEO Gleb Budman said the company does not sell data customers store with it. He said Backblaze would clarify the privacy notice and had taken immediate action to investigate and remediate a separate third-party tool issue.";
export const B2_TRACKING_REPORT_URL =
  "https://www.privacyaffairs.com/backblaze-b2-file-names-linkedin/";
export const B2_TRACKING_REPORT_NOTE =
  "A report published December 1, 2026 described a one-account, one-browser test of the signed-in B2 file browser. The tester reported clicked file names being sent to HubSpot, including after optional cookies were rejected. The report said its captured requests contained no file contents and did not establish how broadly or for how long this happened.";

export type CompareRow = { q: string; them: string; us: string };

export const COMPARE: CompareRow[] = [
  {
    q: "Who can decrypt your files?",
    them: "Whoever holds the keys. If the provider holds them, the provider can.",
    us: "Only identities you hold or share with. Files are sealed on your machine (AES-256-GCM, per-object keys) before upload.",
  },
  {
    q: "What do storage operators see?",
    them: "Depends on the provider's setup and policy.",
    us: "Ciphertext and a padded size. No key, no file names or folder structure (those are sealed inside each object).",
  },
  {
    q: "What protects you if the policy changes?",
    them: "Reading the new policy and opting out in time.",
    us: "The encryption. A policy change cannot hand over a key the network never had.",
  },
  {
    q: "Where does it live?",
    them: "One company's data centers.",
    us: "Three self-healing copies on three separate nodes of a peer-to-peer network; lost copies are re-made from the others.",
  },
  {
    q: "Can you check it?",
    them: "You read the policy.",
    us: "You read the code: the CLI and the c0mpute-sealed format are open source.",
  },
  {
    q: "What about the keys and passwords themselves?",
    them: "Usually a separate password manager.",
    us: "LogicSRC vaults: end-to-end encrypted, team grants hybrid post-quantum (X25519 + ML-KEM-768).",
  },
];

export type MigrateStep = { title: string; text: string; code: string };

export const MIGRATE: MigrateStep[] = [
  {
    title: "Install and make your identity",
    text: "The identity is your key. The CLI makes you save an encrypted backup of it before it will store anything.",
    code: `curl -fsSL https://c0mpute.com/install.sh | sh
c0mpute storage key init --backup-to /media/usb/c0mpute-identity.json`,
  },
  {
    title: "Pull your data down from the old bucket",
    text: "Any tool that already reads your bucket works. With the B2 CLI:",
    code: `b2 sync b2://my-bucket ./restore`,
  },
  {
    title: "Store it encrypted",
    text: "Each object is sealed here and published as ciphertext with three self-healing copies. Keep the c0p1 id it prints.",
    code: `tar czf photos-2026.tgz ./restore/photos
c0mpute storage put photos-2026.tgz
#   c0p1:3f0c9a1e5b7d2c4a8e6f`,
  },
  {
    title: "Or point your backup tool at an encrypted folder (Linux)",
    text: "storage mount is a FUSE folder: every file is sealed when it is closed. Whole-file, so it suits backup archives, not databases.",
    code: `c0mpute storage mount ~/Private --volume backups
restic -r ~/Private/restic init
restic -r ~/Private/restic backup ~/Documents`,
  },
  {
    title: "Put the keys somewhere safe too",
    text: "Your c0mpute identity backup, repository passwords and API keys belong in an end-to-end encrypted vault, not a text file.",
    code: `# https://logicsrc.com/opencreds
logicsrc vault add note --name "c0mpute identity backup" --notes "$(cat /media/usb/c0mpute-identity.json)"
logicsrc vault add key --name RESTIC_PASSWORD --key-type env --value -`,
  },
  {
    title: "Restore anywhere",
    text: "Any machine with your identity can read it back.",
    code: `c0mpute storage get c0p1:3f0c9a1e5b7d2c4a8e6f -o photos-2026.tgz`,
  },
];
