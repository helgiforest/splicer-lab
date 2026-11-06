//! `library.json`, exactly as the Electron app writes it. Fields this port
//! doesn't use yet are kept verbatim (`extra`), so saving later never drops
//! anything the other app relies on.

use serde::{Deserialize, Serialize, Serializer};

/// numbers as JS writes them: an integral value without a trailing ".0"
fn js_num<S: Serializer>(v: &f64, s: S) -> Result<S::Ok, S::Error> {
    if v.fract() == 0.0 && v.abs() < 9.0e15 { s.serialize_i64(*v as i64) } else { s.serialize_f64(*v) }
}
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
    #[serde(default, serialize_with = "js_num")]
    pub w: f64,
    #[serde(default, serialize_with = "js_num")]
    pub h: f64,
    #[serde(default, serialize_with = "js_num")]
    pub size_bytes: f64,
    #[serde(default, serialize_with = "js_num")]
    pub mtime: f64,
    #[serde(default)]
    pub rating: u8,
    #[serde(default, serialize_with = "js_num")]
    pub added_at: f64,
    #[serde(default)]
    pub edits: Option<Value>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Item {
    /// the edits object, created (identity crop) if the photo has none
    pub fn edits_mut(&mut self) -> &mut Map<String, Value> {
        if !matches!(self.edits, Some(Value::Object(_))) {
            let mut m = Map::new();
            m.insert("theta".into(), 0.into());
            m.insert("qcx".into(), 0.into());
            m.insert("qcy".into(), 0.into());
            m.insert("cw".into(), serde_json::Number::from_f64(self.w).map(Value::Number).unwrap_or(Value::Null));
            m.insert("ch".into(), serde_json::Number::from_f64(self.h).map(Value::Number).unwrap_or(Value::Null));
            self.edits = Some(Value::Object(m));
        }
        match &mut self.edits {
            Some(Value::Object(m)) => m,
            _ => unreachable!(),
        }
    }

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

    /// writes the library like the Electron app does (compact JSON), via a
    /// temp file so a crash can never leave half a file
    pub fn save(&self, path: &Path) -> Result<(), String> {
        let text = serde_json::to_string(self).map_err(|e| e.to_string())?;
        let tmp = path.with_extension("json.part");
        std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, path).map_err(|e| e.to_string())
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
