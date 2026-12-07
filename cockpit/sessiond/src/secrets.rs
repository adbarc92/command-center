//! Environment variables that hold a key, for a keyed start (`MODEL PROVIDERS`). The app resolves
//! them (`providers.rs`); the terminal host sets them last, and never keeps them in a request,
//! its record or its info. They reach the session daemon only inside its `spawn` call.

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

/// Environment variables that may hold a resolved key. `Debug` prints the names only; the values
/// are overwritten in memory when dropped. Serialised as a plain map, for the helper.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct RedactedEnv(BTreeMap<String, String>);

impl RedactedEnv {
    pub fn insert(&mut self, name: impl Into<String>, value: impl Into<String>) {
        if let Some(mut old) = self.0.insert(name.into(), value.into()) {
            old.zeroize();
        }
    }

    pub fn iter(&self) -> impl Iterator<Item = (&String, &String)> {
        self.0.iter()
    }

    pub fn get(&self, name: &str) -> Option<&str> {
        self.0.get(name).map(String::as_str)
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl From<BTreeMap<String, String>> for RedactedEnv {
    fn from(map: BTreeMap<String, String>) -> Self {
        RedactedEnv(map)
    }
}

impl Drop for RedactedEnv {
    fn drop(&mut self) {
        for value in self.0.values_mut() {
            value.zeroize();
        }
    }
}

impl fmt::Debug for RedactedEnv {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_map()
            .entries(self.0.keys().map(|k| (k, "<redacted>")))
            .finish()
    }
}

/// What a keyed terminal start adds to the environment, last: the variables to remove, then the
/// ones to set (keys included).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct LaunchSecrets {
    pub remove: Vec<String>,
    pub set: RedactedEnv,
}
