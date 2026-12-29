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
/// JSON-looking values parsed and redacted inside, a repeated key kept as an array.
///
/// The same order as the HTTP middleware's `redactBody(scrubUrlValues(query))`: a top-level
/// url is scrubbed first, then a value that parses as a JSON object or array is walked and
/// every secret key in it, at any depth, replaced.
pub fn redact_query(raw: &str) -> Map<String, Value> {
    let mut out = Map::new();
    for (k, v) in url::form_urlencoded::parse(raw.as_bytes()) {
        let secret = is_secret_key(&k);
        let value = if secret {
            Value::String(REDACTED.to_string())
        } else {
            walk(Value::String(scrub_url(&v).unwrap_or_else(|| v.into_owned())))
        };
        match out.get_mut(k.as_ref()) {
            None => {
                out.insert(k.into_owned(), value);
            }
            // A secret key stays one marker however often it repeats. Decided by the key,
            // never by the value: a value that happens to read "[redacted]" is data.
            Some(_) if secret => {}
            Some(Value::Array(items)) => items.push(value),
            Some(first) => {
                let prev = first.take();
                *first = Value::Array(vec![prev, value]);
            }
        }
    }
    out
}

/// `redactBody`'s walk: strings that parse as a JSON container are replaced by it and
/// walked, secret keys at any depth become the marker.
fn walk(v: Value) -> Value {
    match v {
        Value::String(s) => match parse_json_container(&s) {
            Some(parsed) => walk(parsed),
            None => Value::String(s),
        },
        Value::Array(items) => Value::Array(items.into_iter().map(walk).collect()),
        Value::Object(map) => Value::Object(
            map.into_iter()
                .map(|(k, child)| {
                    let child = if is_secret_key(&k) { Value::String(REDACTED.to_string()) } else { walk(child) };
                    (k, child)
                })
                .collect(),
        ),
        other => other,
    }
}

fn parse_json_container(s: &str) -> Option<Value> {
    let t = s.trim();
    if !t.starts_with('{') && !t.starts_with('[') {
        return None;
    }
    // serde_json's recursion limit (128) bounds a hostile, deeply nested value, so the walk
    // above cannot be driven into a stack overflow through it.
    serde_json::from_str(t).ok()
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
    fn a_value_that_reads_like_the_marker_does_not_swallow_the_next_one() {
        assert_eq!(Value::Object(redact_query("q=%5Bredacted%5D&q=x")), json!({ "q": ["[redacted]", "x"] }));
    }

    #[test]
    fn a_repeated_secret_key_stays_one_marker() {
        assert_eq!(Value::Object(redact_query("token=a&token=b")), json!({ "token": "[redacted]" }));
    }

    #[test]
    fn redacts_inside_a_json_value_at_any_depth_like_redact_body() {
        let q = r#"filter={"token":"x","a":{"password":"p","b":1},"list":[{"secret":2}]}"#;
        assert_eq!(
            Value::Object(redact_query(&q.replace('"', "%22"))),
            json!({ "filter": { "token": "[redacted]", "a": { "password": "[redacted]", "b": 1 }, "list": [{ "secret": "[redacted]" }] } })
        );
    }

    #[test]
    fn a_json_string_nested_in_json_is_walked_too() {
        let v = r#"{"inner":"{\"apikey\":\"k\"}"}"#;
        let q = format!("x={}", url::form_urlencoded::byte_serialize(v.as_bytes()).collect::<String>());
        assert_eq!(Value::Object(redact_query(&q)), json!({ "x": { "inner": { "apikey": "[redacted]" } } }));
    }

    #[test]
    fn a_value_that_only_looks_like_json_is_kept() {
        assert_eq!(Value::Object(redact_query("x=%7Bnope")), json!({ "x": "{nope" }));
    }

    #[test]
    fn an_empty_query_is_an_empty_map() {
        assert!(redact_query("").is_empty());
    }
}
