//! Render Network adapter: observe-only, and it reaches nothing.
//!
//! A Render node is a GUI client that the Render team sends an operator
//! after an interest form and an onboarding queue. The documentation names
//! no node-operator API, no CLI, no price or availability control and no
//! health or rewards interface; the job price per tier is set by the
//! network. So every operation that would act on the venue is blocked, and
//! the adapter never calls the transport.
//!
//! What it can honestly report:
//! * the enrollment state the operator recorded (`Config.enrollment`);
//! * whether the client looks installed, from the one artifact the
//!   documentation names: `rndr-config.ini` in `%localappdata%\OtoyRndrNetwork`.
//!   That path exists only on Windows. The node layer reads the file where it
//!   exists and passes its text in `Config.client_config_text`; only the keys
//!   the documentation shows are parsed.
//!
//! Sources, read on 2026-12-22:
//! * <https://know.rendernetwork.com/general-render-network/what-role-am-i/how-to-get-started-1>
//! * <https://know.rendernetwork.com/general-render-network/what-role-am-i/how-to-get-started-1/connecting-your-node-to-the-rndr-network>
//! * <https://renderfoundation.com/faq>
//! * <https://dispersed.com/node-operator-terms-of-service>
//! * <https://know.rendernetwork.com/the-render-network-api.md>

use crate::adapter::{
    AdapterError, Call, CapabilityMatrix, Ctx, DrainStatus, Enrollment, ExternalReceipt, Health,
    Intent, InventoryItem, MarketAdapter, MarketSide, MatrixBuilder, Obligation, Operation, Probe,
    Published, Quote, QuoteRequest, Reconciled, Withdrawn,
};
use crate::venue::Venue;

pub const NO_OPERATOR_INTERFACE: &str = "no documented node-operator API, CLI, bidding or availability interface; job price per tier is set by the network";
pub const NO_GUI_AUTOMATION: &str =
    "automating the GUI client is unsupported automation and is not done";
pub const NO_HEALTH: &str = "no documented health interface: the node client is a GUI application with no documented status API or CLI";
pub const NO_RECEIPTS: &str = "no documented read of node rewards: the documentation says to watch the payout wallet on a block explorer, which is not a provider interface";
pub const DEMAND_BLOCKED: &str = "job submission API access is granted by whitelist only and the Render Network terms could not be read; the Dispersed user terms forbid third-party access and commercial use";

/// Where the documentation says the client keeps its configuration (Windows only).
pub const CLIENT_CONFIG_PATH: &str = "%localappdata%\\OtoyRndrNetwork\\rndr-config.ini";

#[derive(Clone, Debug)]
pub struct Config {
    /// The pinned client: its version is unpublished.
    pub pinned_version: String,
    /// The documented location of the client configuration file. The node
    /// layer reads it; this crate does no file access.
    pub client_config_path: String,
    /// The text of that file, when the node layer could read it. `None` on
    /// any host that is not the Windows machine running the client.
    pub client_config_text: Option<String>,
    /// The enrollment state the operator recorded: `Pending` after the
    /// interest form, `Approved` once the Render team onboarded the node.
    /// Nothing can be read from Render to confirm it.
    pub enrollment: Option<Enrollment>,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            pinned_version: crate::venue::RENDER.pinned.to_string(),
            client_config_path: CLIENT_CONFIG_PATH.to_string(),
            client_config_text: None,
            enrollment: None,
        }
    }
}

/// The documented parts of `rndr-config.ini`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ClientConfig {
    /// `[octane_gpu_prefs]` `gpuN_prefs`: the GPU number and its roles, any of
    /// `r` (render), `d` (denoise) and `t` (tonemap).
    pub gpu_prefs: Vec<(u32, String)>,
    /// `[general]` `minimize_gui_on_startup`.
    pub minimize_gui_on_startup: Option<bool>,
    /// The file has the `[gpu_pci_bus_ids]` section the client writes. Its
    /// entries are not documented and are not read.
    pub has_gpu_bus_ids: bool,
    /// The file has at least one section the documentation shows.
    pub recognized: bool,
}

/// Parse the documented keys of `rndr-config.ini`. Anything else in the file
/// is ignored: nothing undocumented is interpreted.
pub fn parse_client_config(text: &str) -> ClientConfig {
    let mut out = ClientConfig::default();
    let mut section = String::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if let Some(name) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
            section = name.trim().to_string();
            match section.as_str() {
                "octane_gpu_prefs" | "general" => out.recognized = true,
                "gpu_pci_bus_ids" => {
                    out.recognized = true;
                    out.has_gpu_bus_ids = true;
                }
                _ => {}
            }
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let (key, value) = (key.trim(), value.trim().trim_matches('"'));
        match section.as_str() {
            "octane_gpu_prefs" => {
                let n = key
                    .strip_prefix("gpu")
                    .and_then(|k| k.strip_suffix("_prefs"))
                    .and_then(|n| n.parse::<u32>().ok());
                if let Some(n) = n
                    && value.chars().all(|c| matches!(c, 'r' | 'd' | 't'))
                {
                    out.gpu_prefs.push((n, value.to_string()));
                }
            }
            "general" if key == "minimize_gui_on_startup" => match value {
                "true" => out.minimize_gui_on_startup = Some(true),
                "false" => out.minimize_gui_on_startup = Some(false),
                _ => {}
            },
            _ => {}
        }
    }
    out
}

pub struct Adapter {
    pub config: Config,
}

fn unsupported<T>(operation: Operation, side: MarketSide, reason: &str) -> Result<T, AdapterError> {
    Err(AdapterError::Unsupported {
        venue: Venue::Render,
        operation,
        side,
        reason: reason.to_string(),
    })
}

/// The reason a read has no interface behind it, by side.
fn read_block(side: MarketSide) -> &'static str {
    if side == MarketSide::Demand {
        DEMAND_BLOCKED
    } else {
        NO_OPERATOR_INTERFACE
    }
}

/// The reason a write is refused, by side.
fn write_block(side: MarketSide) -> String {
    if side == MarketSide::Demand {
        DEMAND_BLOCKED.to_string()
    } else {
        format!("{NO_OPERATOR_INTERFACE}; {NO_GUI_AUTOMATION}")
    }
}

impl Adapter {
    pub fn new(config: Config) -> Self {
        Self { config }
    }
}

impl MarketAdapter for Adapter {
    fn venue(&self) -> Venue {
        Venue::Render
    }

    fn capabilities(&self, qualified: bool) -> CapabilityMatrix {
        use MarketSide::Supply;
        let write = write_block(Supply);
        MatrixBuilder::new(Venue::Render, &self.config.pinned_version, qualified)
            .observe(Supply, Operation::Probe, "the enrollment state the operator recorded and the documented rndr-config.ini, read by the node layer; nothing is read from Render")
            .observe(Supply, Operation::Capabilities, "static: observe-only")
            .blocked(Supply, Operation::Health, NO_HEALTH)
            .blocked(Supply, Operation::Receipts, NO_RECEIPTS)
            .blocked(Supply, Operation::Inventory, NO_OPERATOR_INTERFACE)
            .blocked(Supply, Operation::Quote, NO_OPERATOR_INTERFACE)
            .blocked(Supply, Operation::Obligations, NO_OPERATOR_INTERFACE)
            .blocked(Supply, Operation::Reconcile, NO_OPERATOR_INTERFACE)
            .blocked(Supply, Operation::Plan, &write)
            .blocked(Supply, Operation::Publish, &write)
            .blocked(Supply, Operation::Amend, &write)
            .blocked(Supply, Operation::Withdraw, &write)
            .blocked(Supply, Operation::Drain, &write)
            .block_rest(MarketSide::Demand, DEMAND_BLOCKED)
            .build()
    }

    fn probe(&mut self, _cx: &mut Ctx<'_>) -> Result<Probe, AdapterError> {
        let mut blockers = Vec::new();
        let mut notes = Vec::new();
        let parsed = self
            .config
            .client_config_text
            .as_deref()
            .map(parse_client_config);
        let installed = parsed.as_ref().map(|c| c.recognized).unwrap_or(false);
        match &parsed {
            None => blockers.push(format!(
                "the Render client configuration ({}) was not supplied: the path exists only on the Windows machine that runs the client, so this host cannot tell whether the client is installed",
                self.config.client_config_path
            )),
            Some(c) if !c.recognized => blockers.push(format!("the supplied text has none of the sections documented for {}", self.config.client_config_path)),
            Some(c) => {
                for (n, roles) in &c.gpu_prefs {
                    notes.push(format!("gpu{n} roles: {roles} (r render, d denoise, t tonemap)"));
                }
                if let Some(m) = c.minimize_gui_on_startup {
                    notes.push(format!("minimize_gui_on_startup = {m}"));
                }
                if c.has_gpu_bus_ids {
                    notes.push("the client has written its detected GPU list".to_string());
                }
            }
        }
        let enrollment = self.config.enrollment.unwrap_or(Enrollment::Unknown);
        match enrollment {
            Enrollment::Pending => blockers.push("the operator applied through the Render Network interest form and awaits onboarding by the Render team".to_string()),
            Enrollment::NotEnrolled => blockers.push("not enrolled: operators join through the Render Network interest form and an onboarding queue".to_string()),
            Enrollment::Unknown => blockers.push("the operator has not recorded an enrollment state, and Render documents no way to read one".to_string()),
            Enrollment::Approved => notes.push("approved according to the operator's record; nothing read from Render confirms it".to_string()),
        }
        blockers.push(NO_OPERATOR_INTERFACE.to_string());
        blockers.push(NO_GUI_AUTOMATION.to_string());
        notes.push(format!("pinned: {}", self.config.pinned_version));
        Ok(Probe {
            venue: Venue::Render,
            installed,
            // The client's version is not published and no documented file states it.
            version: None,
            version_supported: false,
            enrollment,
            account: None,
            // Never proven by provider state: there is no interface to prove it with.
            eligible: false,
            blockers,
            notes,
        })
    }

    fn health(&mut self, _cx: &mut Ctx<'_>) -> Result<Health, AdapterError> {
        unsupported(Operation::Health, MarketSide::Supply, NO_HEALTH)
    }

    fn inventory(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
    ) -> Result<Vec<InventoryItem>, AdapterError> {
        unsupported(Operation::Inventory, side, read_block(side))
    }

    fn quote(&mut self, _cx: &mut Ctx<'_>, req: &QuoteRequest) -> Result<Vec<Quote>, AdapterError> {
        unsupported(Operation::Quote, req.side, read_block(req.side))
    }

    fn plan(&self, intent: &Intent) -> Result<Vec<Call>, AdapterError> {
        unsupported(Operation::Plan, intent.side, &write_block(intent.side))
    }

    fn publish(&mut self, _cx: &mut Ctx<'_>, intent: &Intent) -> Result<Published, AdapterError> {
        unsupported(Operation::Publish, intent.side, &write_block(intent.side))
    }

    fn amend(
        &mut self,
        _cx: &mut Ctx<'_>,
        _reference: &str,
        intent: &Intent,
    ) -> Result<Published, AdapterError> {
        unsupported(Operation::Amend, intent.side, &write_block(intent.side))
    }

    fn withdraw(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _reference: &str,
        _op_id: &str,
    ) -> Result<Withdrawn, AdapterError> {
        unsupported(Operation::Withdraw, side, &write_block(side))
    }

    fn obligations(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
    ) -> Result<Vec<Obligation>, AdapterError> {
        unsupported(Operation::Obligations, side, read_block(side))
    }

    fn drain(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _op_id: &str,
    ) -> Result<DrainStatus, AdapterError> {
        unsupported(Operation::Drain, side, &write_block(side))
    }

    fn receipts(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _since: i64,
    ) -> Result<Vec<ExternalReceipt>, AdapterError> {
        unsupported(
            Operation::Receipts,
            side,
            if side == MarketSide::Demand {
                DEMAND_BLOCKED
            } else {
                NO_RECEIPTS
            },
        )
    }

    fn reconcile(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _op_id: &str,
    ) -> Result<Reconciled, AdapterError> {
        unsupported(Operation::Reconcile, side, read_block(side))
    }
}
