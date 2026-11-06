//! `library.json`, exactly as the Electron app writes it. Fields this port
//! doesn't use yet are kept verbatim (`extra`), so saving later never drops
//! anything the other app relies on.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: String,
    pub path: String,
    pub name: String,
    #[serde(default)]
    pub folder: String,
    #[serde(default)]
    pub w: f64,
    #[serde(default)]
    pub h: f64,
    #[serde(default)]
    pub size_bytes: f64,
    #[serde(default)]
    pub mtime: f64,
    #[serde(default)]
    pub rating: u8,
    #[serde(default)]
    pub added_at: f64,
    #[serde(default)]
    pub edits: Option<Value>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Item {
    /// has any edit at all (crop, color, retouch…)
    pub fn is_edited(&self) -> bool {
        matches!(&self.edits, Some(Value::Object(m)) if !m.is_empty())
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Library {
    #[serde(default)]
    pub items: Vec<Item>,
    #[serde(default)]
    pub watched_roots: Vec<Value>,
    #[serde(default)]
    pub settings: Value,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Library {
    pub fn load(path: &Path) -> Result<Library, String> {
        let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))
    }

    /// folders in display order, with how many photos each holds
    pub fn folders(&self) -> Vec<(String, usize)> {
        let mut map: std::collections::BTreeMap<String, usize> = Default::default();
        for it in &self.items {
            *map.entry(it.folder.clone()).or_default() += 1;
        }
        map.into_iter().collect()
    }
}
