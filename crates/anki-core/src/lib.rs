pub mod agent;
pub mod anki_import;
pub mod db;
pub mod drill;
pub mod kimi;
pub mod lecture;
pub mod markdown;
pub mod media;
pub mod models;
pub mod optimizer;
pub mod plugins;
pub mod scheduler;
pub mod stats;
pub mod sync;
pub mod workspace;

pub use models::*;
pub use workspace::{find_desktop_root, Workspace, IS_TRIAL};
