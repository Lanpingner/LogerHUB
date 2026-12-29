//! Redaction, restated from `packages/client/src/redact.ts`.
//!
//! Only the parts a proxy line needs: secret query keys by name, and a url carried as a
//! value cut back to scheme, host and path. `tests/ts_agreement.rs` holds the two lists to
//! the TypeScript client's.

use serde_json::{Map, Value};
use unicode_normalization::UnicodeNormalization;

pub const DEFAULT_REDACT_KEYS: &[&str] = &[
    "password", "pass", "token", "secret", "apikey", "api_key", "authorization",
    "credential", "card", "cardnumber", "cvv", "ssn", "otp", "refresh_token",
    "passwd", "pwd", "jwt", "bearer", "cookie", "sessionid",
];

/// Keys containing any of these, after normalisation, are redacted. Deliberately no bare "key".
pub const SECRET_SUBSTRINGS: &[&str] = &["password", "secret", "token", "credential", "apikey", "privatekey"];

pub const REDACTED: &str = "[redacted]";

/// Lower-cased, NFKC-folded, non-alphanumerics stripped, as both clients do: `API-KEY`,
/// `api.key` and the fullwidth `ＡＰＩ_ＫＥＹ` all land on `apikey`.
pub fn normalise_key(key: &str) -> String {
    key.nfkc().flat_map(char::to_lowercase).filter(char::is_ascii_alphanumeric).collect()
}

pub fn is_secret_key(key: &str) -> bool {
    let n = normalise_key(key);
    !n.is_empty()
        && (DEFAULT_REDACT_KEYS.iter().any(|k| normalise_key(k) == n) || SECRET_SUBSTRINGS.iter().any(|s| n.contains(s)))
}

/// An http(s) url carrying a query, fragment or userinfo, cut back to scheme, host and path.
/// `None` when there is nothing to remove or it is not such a url, so an ordinary value
/// survives byte for byte.
pub fn scrub_url(raw: &str) -> Option<String> {
    let lower = raw.get(..8).unwrap_or(raw).to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return None;
    }
    let u = url::Url::parse(raw).ok()?;
    if u.query().is_none() && u.fragment().is_none() && u.username().is_empty() && u.password().is_none() {
        return None;
    }
    let host = u.host_str()?;
    let port = u.port().map(|p| format!(":{p}")).unwrap_or_default();
    Some(format!("{}://{}{}{}", u.scheme(), host, port, u.path()))
}

/// A raw query string as a map: percent-decoded, secret keys redacted, url values scrubbed,
/// a repeated key kept as an array.
pub fn redact_query(raw: &str) -> Map<String, Value> {
    let mut out = Map::new();
    for (k, v) in url::form_urlencoded::parse(raw.as_bytes()) {
        let value = if is_secret_key(&k) {
            Value::String(REDACTED.to_string())
        } else {
            Value::String(scrub_url(&v).unwrap_or_else(|| v.into_owned()))
        };
        match out.get_mut(k.as_ref()) {
            None => {
                out.insert(k.into_owned(), value);
            }
            // A secret key stays one "[redacted]" however often it repeats.
            Some(Value::String(s)) if s == REDACTED => {}
            Some(Value::Array(items)) => items.push(value),
            Some(first) => {
                let prev = first.take();
                *first = Value::Array(vec![prev, value]);
            }
        }
    }
    out
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn folds_case_punctuation_and_fullwidth_forms() {
        assert_eq!(normalise_key("API-KEY"), "apikey");
        assert_eq!(normalise_key("api.key"), "apikey");
        assert_eq!(normalise_key("ＡＰＩ_ＫＥＹ"), "apikey");
    }

    #[test]
    fn a_key_is_secret_by_exact_name_or_by_substring() {
        assert!(is_secret_key("pwd"));
        assert!(is_secret_key("X-Refresh-Token"));
        assert!(is_secret_key("db_password_hash"));
        assert!(!is_secret_key("page"));
        // Deliberately no bare "key": `sort_key` is not a credential.
        assert!(!is_secret_key("sort_key"));
        assert!(!is_secret_key(""));
    }

    #[test]
    fn scrubs_only_a_url_that_carries_something() {
        assert_eq!(scrub_url("https://x.io/a?sig=1").as_deref(), Some("https://x.io/a"));
        assert_eq!(scrub_url("https://u:pw@x.io/a").as_deref(), Some("https://x.io/a"));
        assert_eq!(scrub_url("https://x.io/a#frag").as_deref(), Some("https://x.io/a"));
        assert_eq!(scrub_url("https://x.io/a"), None);
        assert_eq!(scrub_url("mailto:a@b.c?subject=x"), None);
        assert_eq!(scrub_url("not a url"), None);
    }

    #[test]
    fn redacts_a_query_by_key_and_by_url_value() {
        let got = redact_query("token=abc&page=2&next=https://x.io/a?sig=1");
        assert_eq!(Value::Object(got), json!({ "token": "[redacted]", "page": "2", "next": "https://x.io/a" }));
    }

    #[test]
    fn keeps_a_repeated_key_as_an_array() {
        assert_eq!(Value::Object(redact_query("a=1&a=2")), json!({ "a": ["1", "2"] }));
    }

    #[test]
    fn decodes_percent_and_plus() {
        assert_eq!(Value::Object(redact_query("q=a%20b+c")), json!({ "q": "a b c" }));
    }

    #[test]
    fn an_empty_query_is_an_empty_map() {
        assert!(redact_query("").is_empty());
    }
}
