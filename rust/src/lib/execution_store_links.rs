use links_notation::{parse_lino_to_links_with_config, LiNo, ParserConfig};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::process::{Command, Stdio};

type LinkedProperties = HashMap<String, String>;

#[derive(Default)]
pub(super) struct LinkedRecords {
    pub(super) uuids: HashSet<String>,
    pub(super) properties: HashMap<String, LinkedProperties>,
}

impl LinkedRecords {
    pub(super) fn parse(output: &str) -> Result<Self, String> {
        let config = ParserConfig::new().with_max_depth(8);
        let matches = parse_lino_to_links_with_config(output, &config)
            .map_err(|_| "Failed to parse linked records".to_owned())?;
        let mut records = Self::default();
        for transition in matches {
            // clink prints each match as (before) (after). Inspect the after links.
            let LiNo::Link { values, .. } = transition else {
                continue;
            };
            let [_, LiNo::Link { values, .. }] = values.as_slice() else {
                continue;
            };
            for link in values {
                let LiNo::Link {
                    id: Some(id),
                    values,
                } = link
                else {
                    continue;
                };
                let [LiNo::Ref(source), LiNo::Ref(target)] = values.as_slice() else {
                    continue;
                };
                if source == "ExecutionRecord" && target == id && source != id {
                    records.uuids.insert(id.clone());
                } else if let Some(key) = id.strip_prefix(source).and_then(|s| s.strip_prefix('.'))
                {
                    records
                        .properties
                        .entry(source.clone())
                        .or_default()
                        .insert(key.to_owned(), target.clone());
                }
            }
        }
        Ok(records)
    }
}

pub(super) fn different_properties(
    expected: Value,
    actual: Option<&LinkedProperties>,
) -> Vec<String> {
    let expected = expected
        .as_object()
        .expect("record serializes to an object");
    let keys: BTreeSet<_> = expected
        .iter()
        .filter(|(_, value)| !value.is_null())
        .map(|(key, _)| key)
        .chain(actual.into_iter().flat_map(|values| values.keys()))
        .collect();
    keys.into_iter()
        .filter(|key| {
            let Some(value) = expected.get(*key).filter(|value| !value.is_null()) else {
                return true;
            };
            let Some(text) = actual
                .and_then(|values| values.get(*key))
                .and_then(|target| target.strip_prefix(key.as_str()))
                .and_then(|target| target.strip_prefix('='))
            else {
                return true;
            };
            match value {
                Value::String(value) => text != value,
                _ => serde_json::from_str::<Value>(text).as_ref().ok() != Some(value),
            }
        })
        .cloned()
        .collect()
}

/// Quote text as a clink reference: `"..."` with inner quotes doubled.
/// clink 4.x rejects backslash escapes inside references.
pub fn clink_reference(text: &str) -> String {
    format!("\"{}\"", text.replace('"', "\"\""))
}

/// Check if clink is installed
pub fn is_clink_installed() -> bool {
    Command::new("clink")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

impl super::ExecutionStore {
    pub(super) fn read_linked_records(&self, uuid: &str) -> Result<LinkedRecords, String> {
        let pattern = format!("(($record: ExecutionRecord {uuid}) ($id: {uuid} $value))");
        let output = self
            .exec_clink(&format!("({pattern} {pattern})"), &["--changes"])
            .map_err(|_| "Failed to query links database".to_owned())?;
        LinkedRecords::parse(&output)
    }
}
