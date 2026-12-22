//! API keys the user connected, kept in Windows Credential Manager or the macOS Keychain.

/// Provider id in the interface, and the key name the worker uses.
const PROVIDERS: [(&str, &str); 3] = [
    ("groq", "GROQ_API_KEY"),
    ("gemini", "GEMINI_API_KEY"),
    ("custom-openai", "CUSTOM_OPENAI_API_KEY"),
];

fn key_name(provider: &str) -> Result<&'static str, String> {
    PROVIDERS
        .iter()
        .find(|(id, _)| *id == provider)
        .map(|(_, name)| *name)
        .ok_or_else(|| "Relay does not keep a key for this provider.".to_string())
}

#[cfg(any(windows, target_os = "macos"))]
mod system {
    const SERVICE: &str = "io.github.ryan1dsouza.relay";

    fn entry(name: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(SERVICE, name)
            .map_err(|err| format!("The credential store is not available: {err}"))
    }

    pub fn save(name: &str, key: &str) -> Result<(), String> {
        entry(name)?
            .set_password(key)
            .map_err(|err| format!("The key could not be saved: {err}"))
    }

    pub fn load(name: &str) -> Option<String> {
        entry(name).ok()?.get_password().ok()
    }

    pub fn remove(name: &str) -> Result<(), String> {
        match entry(name)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(format!("The key could not be removed: {err}")),
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod system {
    pub fn save(name: &str, _key: &str) -> Result<(), String> {
        Err(format!("Saving keys is not supported on this system yet. Put {name} in Relay's .env file."))
    }

    pub fn load(_name: &str) -> Option<String> {
        None
    }

    pub fn remove(_name: &str) -> Result<(), String> {
        Ok(())
    }
}

pub fn save(provider: &str, key: &str) -> Result<(), String> {
    system::save(key_name(provider)?, key)
}

pub fn remove(provider: &str) -> Result<(), String> {
    system::remove(key_name(provider)?)
}

/// Variables for a new worker. It takes them out of its environment as soon as it starts.
#[cfg_attr(test, allow(dead_code))]
pub fn worker_env() -> Vec<(String, String)> {
    PROVIDERS
        .iter()
        .filter_map(|(_, name)| Some((format!("RELAY_STORED_{name}"), system::load(name)?)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_providers_are_refused() {
        assert!(save("openrouter", "x").is_err());
        assert!(remove("../groq").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn saves_loads_and_removes_a_key() {
        // A name of its own, so a real key is never touched.
        let name = format!("RELAY_TEST_{}", std::process::id());
        system::save(&name, "not-a-real-key").unwrap();
        assert_eq!(system::load(&name).as_deref(), Some("not-a-real-key"));
        system::remove(&name).unwrap();
        assert_eq!(system::load(&name), None);
        system::remove(&name).unwrap();
    }
}
