use std::collections::HashMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::agent::prompts::DeckProfile;
use crate::media::sha256_hex;
use crate::models::{CoreError, CoreResult, PluginProfileSummary, PluginSummary};

const MAX_MANIFEST_BYTES: usize = 32 * 1024;
const MAX_ADDENDUM_CHARS: usize = 1500;
const WINDOWS_RESERVED: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "lpt1", "lpt2", "lpt3",
];

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BaseProfileKind {
    Concept,
    Language,
}

impl From<BaseProfileKind> for DeckProfile {
    fn from(k: BaseProfileKind) -> Self {
        match k {
            BaseProfileKind::Concept => DeckProfile::Concept,
            BaseProfileKind::Language => DeckProfile::Language,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginLintOverrides {
    pub answer_soft_chars: Option<usize>,
    pub answer_hard_chars: Option<usize>,
    pub allow_enumeration: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginProfileDef {
    pub id: String,
    pub label: String,
    pub base: BaseProfileKind,
    #[serde(default)]
    pub deck_prefixes: Vec<String>,
    #[serde(default)]
    pub system_prompt_addendum: String,
    #[serde(default)]
    pub lint: PluginLintOverrides,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginManifest {
    pub schema_version: u32,
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub profiles: Vec<PluginProfileDef>,
}

#[derive(Debug, Clone)]
pub struct LoadedPlugin {
    pub manifest: PluginManifest,
    pub sha256: String,
    pub enabled: bool,
    pub needs_reapproval: bool,
}

#[derive(Debug, Clone)]
pub struct ResolvedProfile {
    pub id: String,
    pub label: String,
    pub base: DeckProfile,
    pub addendum: Option<String>,
    pub answer_soft_chars: usize,
    pub answer_hard_chars: usize,
    pub allow_enumeration: bool,
}

impl ResolvedProfile {
    pub fn from_builtin(base: DeckProfile) -> Self {
        match base {
            DeckProfile::Concept => Self {
                id: "concept".into(),
                label: "概念单点".into(),
                base,
                addendum: None,
                answer_soft_chars: 120,
                answer_hard_chars: 170,
                allow_enumeration: false,
            },
            DeckProfile::Language => Self {
                id: "language".into(),
                label: "语言原句".into(),
                base,
                addendum: None,
                answer_soft_chars: 120,
                answer_hard_chars: 170,
                allow_enumeration: false,
            },
        }
    }
}

fn is_valid_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 64 {
        return false;
    }
    if WINDOWS_RESERVED.contains(&id) {
        return false;
    }
    let bytes = id.as_bytes();
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

pub fn ensure_example_plugin(plugins_dir: &Path) -> CoreResult<()> {
    let ex_dir = plugins_dir.join("finance-case");
    let ex_file = ex_dir.join("plugin.json");
    if ex_file.exists() {
        return Ok(());
    }
    fs::create_dir_all(&ex_dir)?;
    let sample = r#"{
  "schemaVersion": 1,
  "id": "finance-case",
  "name": "财经与案例拆解扩展",
  "description": "针对财经/商业分析卡组强化「指标定义 → 极端案例 → 失灵边界」三角度制卡（默认未启用，可在设置中一键启用）。",
  "profiles": [
    {
      "id": "finance-case",
      "label": "财经案例分析",
      "base": "concept",
      "deckPrefixes": ["anki/财经", "财经"],
      "systemPromptAddendum": "财经与金融概念优先围绕「核心指标含义」「极端情景推演」或「体系失效机理」设问；涉及公式时使用标准 LaTeX ($...$)，并在 hint 中给出一句直观直觉。",
      "lint": {
        "answerSoftChars": 135,
        "answerHardChars": 190,
        "allowEnumeration": false
      }
    }
  ]
}
"#;
    fs::write(&ex_file, sample)?;
    Ok(())
}

/// Strictly loads declarative `plugins/<id>/plugin.json` manifests:
/// rejects symlinks, unknown fields, invalid IDs, and oversized files.
/// Plugins stay disabled unless their exact SHA-256 matches local user approval.
pub fn scan_plugins(
    plugins_dir: &Path,
    approved_hashes: &HashMap<String, String>,
) -> CoreResult<Vec<LoadedPlugin>> {
    if !plugins_dir.exists() {
        return Ok(Vec::new());
    }
    if fs::symlink_metadata(plugins_dir)?.file_type().is_symlink() {
        return Err(CoreError::Validation("plugins 目录不能是符号链接。".into()));
    }

    let mut out = Vec::new();
    let mut entries: Vec<_> = fs::read_dir(plugins_dir)?
        .filter_map(|e| e.ok())
        .collect();
    entries.sort_by_key(|e| e.file_name());

    for entry in entries {
        let dir_name = entry.file_name().to_string_lossy().to_string();
        if dir_name.starts_with('.') || !is_valid_id(&dir_name) {
            continue;
        }
        let dir_path = entry.path();
        let Ok(dir_meta) = fs::symlink_metadata(&dir_path) else {
            continue;
        };
        if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
            continue;
        }
        let manifest_path = dir_path.join("plugin.json");
        let Ok(file_meta) = fs::symlink_metadata(&manifest_path) else {
            continue;
        };
        if file_meta.file_type().is_symlink()
            || !file_meta.is_file()
            || file_meta.len() as usize > MAX_MANIFEST_BYTES
        {
            continue;
        }
        let Ok(bytes) = fs::read(&manifest_path) else {
            continue;
        };
        let Ok(manifest) = serde_json::from_slice::<PluginManifest>(&bytes) else {
            continue;
        };
        if manifest.schema_version != 1 || manifest.id != dir_name {
            continue;
        }
        if manifest.profiles.len() > 8
            || manifest
                .profiles
                .iter()
                .any(|p| !is_valid_id(&p.id) || p.system_prompt_addendum.chars().count() > MAX_ADDENDUM_CHARS)
        {
            continue;
        }

        let digest = sha256_hex(&bytes);
        let (enabled, needs_reapproval) = match approved_hashes.get(&manifest.id) {
            Some(saved) if saved == &digest => (true, false),
            Some(_) => (false, true),
            None => (false, false),
        };

        out.push(LoadedPlugin {
            manifest,
            sha256: digest,
            enabled,
            needs_reapproval,
        });
    }
    Ok(out)
}

pub fn to_plugin_summaries(plugins: &[LoadedPlugin]) -> Vec<PluginSummary> {
    plugins
        .iter()
        .map(|p| PluginSummary {
            id: p.manifest.id.clone(),
            name: p.manifest.name.clone(),
            description: p.manifest.description.clone(),
            sha256: p.sha256.clone(),
            enabled: p.enabled,
            needs_reapproval: p.needs_reapproval,
            profiles: p
                .manifest
                .profiles
                .iter()
                .map(|pr| PluginProfileSummary {
                    id: pr.id.clone(),
                    label: pr.label.clone(),
                    base: match pr.base {
                        BaseProfileKind::Concept => "concept".into(),
                        BaseProfileKind::Language => "language".into(),
                    },
                    deck_prefixes: pr.deck_prefixes.clone(),
                })
                .collect(),
        })
        .collect()
}

fn deck_matches_prefix(deck_id: &str, prefix: &str) -> bool {
    let d = deck_id.trim().trim_matches('/');
    let p = prefix.trim().trim_matches('/');
    if p.is_empty() {
        return false;
    }
    d == p || d.starts_with(&format!("{}/", p))
}

/// Resolve active profile deterministically: explicit profile ID > enabled plugin deck-prefix match > built-in auto-detect.
pub fn resolve_profile(
    deck_id: &str,
    explicit: Option<&str>,
    loaded_plugins: &[LoadedPlugin],
) -> ResolvedProfile {
    let from_def = |def: &PluginProfileDef| -> ResolvedProfile {
        let base: DeckProfile = def.base.into();
        let soft = def.lint.answer_soft_chars.unwrap_or(120).clamp(60, 300);
        let hard = def.lint.answer_hard_chars.unwrap_or(170).clamp(soft + 20, 420);
        ResolvedProfile {
            id: def.id.clone(),
            label: def.label.clone(),
            base,
            addendum: if def.system_prompt_addendum.trim().is_empty() {
                None
            } else {
                Some(def.system_prompt_addendum.trim().to_string())
            },
            answer_soft_chars: soft,
            answer_hard_chars: hard,
            allow_enumeration: def.lint.allow_enumeration.unwrap_or(false),
        }
    };

    if let Some(exp) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        if exp == "concept" {
            return ResolvedProfile::from_builtin(DeckProfile::Concept);
        }
        if exp == "language" {
            return ResolvedProfile::from_builtin(DeckProfile::Language);
        }
        for plugin in loaded_plugins.iter().filter(|p| p.enabled) {
            if let Some(def) = plugin.manifest.profiles.iter().find(|pr| pr.id == exp) {
                return from_def(def);
            }
        }
    }

    // Longest-prefix deterministic match among enabled plugins
    let mut best: Option<(usize, &PluginProfileDef)> = None;
    for plugin in loaded_plugins.iter().filter(|p| p.enabled) {
        for def in &plugin.manifest.profiles {
            for pref in &def.deck_prefixes {
                if deck_matches_prefix(deck_id, pref) {
                    let score = pref.len();
                    if best.map(|(s, _)| score > s).unwrap_or(true) {
                        best = Some((score, def));
                    }
                }
            }
        }
    }
    if let Some((_, def)) = best {
        return from_def(def);
    }

    ResolvedProfile::from_builtin(DeckProfile::detect(deck_id, None))
}
