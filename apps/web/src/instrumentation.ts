// Runs once when this Next server starts. Starts the chat run manager so
// answers that a previous server (killed by a deploy) was still generating are
// taken over and finished here, without waiting for anyone to reconnect.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { runManager } = await import("./lib/chat/run-manager");
    runManager();
  } catch (e) {
    console.error("chat runs: could not start the run manager", e);
  }
  // Node earnings history for /dashboard/nodes: copy credited jobs out of the
  // aggregators before their in-memory 24h window forgets them.
  try {
    const { startRecorder } = await import("./lib/earnings/recorder");
    startRecorder();
  } catch (e) {
    console.error("node earnings: could not start the recorder", e);
  }
  // The public capacity log (/capacity): what every node has free, each five minutes.
  try {
    const { startCapacityRecorder } = await import("./lib/capacity/server");
    startCapacityRecorder();
  } catch (e) {
    console.error("capacity log: could not start the recorder", e);
  }
  // Disk (hosting) dues for /dashboard/disk: copy each finished hour out of
  // the gateways before their receipts age out.
  try {
    const { startDiskRecorder } = await import("./lib/disk/recorder");
    startDiskRecorder();
  } catch (e) {
    console.error("disk dues: could not start the recorder", e);
  }
  // Fleet alerts per account (node offline, earnings drop, update failed,
  // disk low), evaluated every minute by one server at a time.
  try {
    const { startFleetAlerts } = await import("./lib/accounts/alerts-runner");
    startFleetAlerts();
  } catch (e) {
    console.error("fleet alerts: could not start", e);
  }
  // Gallery "Get listed": badge hit counts, the 30-day free queue and the
  // weekly badge re-checks.
  try {
    const { startGalleryTicker } = await import("./lib/gallery/server");
    startGalleryTicker();
  } catch (e) {
    console.error("gallery: could not start the ticker", e);
  }
  // Experts store: run the signed manifests past the DIP-0036 labeler once.
  try {
    const { startExpertsModeration } = await import("./lib/experts/server");
    startExpertsModeration();
  } catch (e) {
    console.error("experts: could not start the moderation pass", e);
  }
  // Plugin store: daily signals refresh; upstream commits become pending re-scans.
  try {
    const { startStoreRefresh } = await import("./lib/store/server");
    startStoreRefresh();
  } catch (e) {
    console.error("store: could not start the refresh", e);
  }
  // Rent-a-marketer (DIP 0039): run the marketers that are due, every minute.
  try {
    const { startMarketers } = await import("./lib/marketer/server");
    startMarketers();
  } catch (e) {
    console.error("marketers: could not start", e);
  }
  // Sandboxes (DIP 0055): bill live processes hourly (host polls bill them
  // more often) and charge each day's snapshot storage over the free GiB.
  try {
    const { startSandboxTicker } = await import("./lib/sandbox/server");
    startSandboxTicker();
  } catch (e) {
    console.error("sandboxes: could not start the ticker", e);
  }
  // Rent-a-GPU on cloud providers: bill each hour, renew, delete ended boxes.
  try {
    const { startGpuRentals } = await import("./lib/gpu-cloud/server");
    startGpuRentals();
  } catch (e) {
    console.error("gpu rentals: could not start", e);
  }
  // Managed fine-tuning (DIP 0056): advance jobs, delete GPUs of ended ones.
  try {
    const { startTrainJobs } = await import("./lib/train/server");
    startTrainJobs();
  } catch (e) {
    console.error("train: could not start", e);
  }
  // Rent-a-builder (DIP 0042): start the builder runs that are due.
  try {
    const { startBuilders } = await import("./lib/builder/server");
    startBuilders();
  } catch (e) {
    console.error("builders: could not start", e);
  }
  // Account databases (DIP 0047 phase 3): charge each metered hour to its owner.
  try {
    const { startDbBilling } = await import("./lib/databases/billing-runner");
    startDbBilling();
  } catch (e) {
    console.error("database billing: could not start", e);
  }
  // Account databases (DIP 0047 phase 3): step memory and CPU with the load.
  try {
    const { startDbAutoscale } = await import("./lib/databases/autoscale-runner");
    startDbAutoscale();
  } catch (e) {
    console.error("database autoscale: could not start", e);
  }
  // Rent-a-dbadmin (DIP 0045): run the database checks that are due.
  try {
    const { startDbadmins } = await import("./lib/dbadmin/server");
    startDbadmins();
  } catch (e) {
    console.error("dbadmins: could not start", e);
  }
}
