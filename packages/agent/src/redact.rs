//! Redaction, restated from `packages/client/src/redact.ts`.
//!
//! Only the parts a proxy line needs: secret query keys by name, and a url carried as a
//! value cut back to scheme, host and path. `tests/ts_agreement.rs` holds the two lists to
//! the TypeScript client's.

use std::sync::LazyLock;

use regex::Regex;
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
/// What replaces a value that could not be redacted with confidence: never the raw value.
pub const UNREDACTABLE: &str = "[unredactable]";

/// How deep a value may nest, counting a JSON string re-read as one more level. Well under
/// serde_json's own 128, leaving room for the spool line, entry, meta and query around it,
/// so whatever this produces can always be read back.
const MAX_DEPTH: usize = 32;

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
            walk(Value::String(v.into_owned()), 0)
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

/// `redactBody`'s walk: a string that parses as a JSON container is replaced by it and
/// walked, secret keys at any depth become the marker, and every other string leaf gets
/// the url scrub. Stricter than the TypeScript client in one way, deliberately: it scrubs
/// urls inside JSON too, where the middleware scrubs only top-level values.
fn walk(v: Value, depth: usize) -> Value {
    if depth > MAX_DEPTH {
        return Value::String(UNREDACTABLE.to_string());
    }
    match v {
        Value::String(s) => match container(&s) {
            Container::Parsed(parsed) => walk(parsed, depth + 1),
            Container::Broken => Value::String(UNREDACTABLE.to_string()),
            // An http(s) url the `url` crate reads is scrubbed exactly; anything else gets the
            // free-text scrub — every authority's userinfo and every query and fragment go —
            // rather than a guess at whether it is a url.
            Container::NotJson => Value::String(scrub_url(&s).unwrap_or_else(|| scrub_value(&s))),
        },
        Value::Array(items) => Value::Array(items.into_iter().map(|i| walk(i, depth + 1)).collect()),
        Value::Object(map) => Value::Object(
            map.into_iter()
                .map(|(k, child)| {
                    let child = if is_secret_key(&k) { Value::String(REDACTED.to_string()) } else { walk(child, depth + 1) };
                    (k, child)
                })
                .collect(),
        ),
        other => other,
    }
}

enum Container {
    NotJson,
    Parsed(Value),
    /// Starts like JSON and serde_json would not read it: a number out of range, a lone
    /// surrogate, nesting past its limit. JavaScript reads some of these and redacts them,
    /// so passing the text through would ship what the other client hides — and guessing
    /// whether it names a secret is beaten by an escaped or fullwidth key. Always the marker.
    Broken,
}

fn container(s: &str) -> Container {
    let t = s.trim();
    if !t.starts_with('{') && !t.starts_with('[') {
        return Container::NotJson;
    }
    match serde_json::from_str(t) {
        Ok(v) => Container::Parsed(v),
        Err(_) => Container::Broken,
    }
}

/// A query or fragment runs to the next whitespace. Not to a quote: a quote is legal inside
/// a query, and stopping there leaves the rest of it in the line.
static QUERY_IN_TEXT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([?#])\S*").expect("query regex"));
/// Every `//authority` in a raw log line, up to the next `/` or whitespace.
static AUTHORITY_IN_TEXT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"//([^/\s]*)").expect("authority regex"));
/// Every `//authority` in one decoded value, up to the next `/`: decoding puts spaces back,
/// so whitespace does not end anything here.
static AUTHORITY_IN_VALUE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"//([^/]*)").expect("authority regex"));

/// An authority without its userinfo. When it holds both an `@` and a `?` or `#`, there is
/// no telling `u:p?w@h` from `h?email=a@b` by looking, so the whole authority goes — and
/// the marker ends in `?`, so the query cut that follows removes everything after it too.
fn scrub_authority(auth: &str) -> String {
    match auth.rfind('@') {
        Some(_) if auth.contains(['?', '#']) => format!("{REDACTED}?"),
        Some(at) => auth[at + 1..].to_string(),
        None => auth.to_string(),
    }
}

fn strip_userinfo(t: &str, authority: &Regex) -> String {
    authority.replace_all(t, |c: &regex::Captures| format!("//{}", scrub_authority(&c[1]))).into_owned()
}

/// Free text with every url's userinfo removed, and nothing else changed: for a request
/// target, whose query is redacted by key separately.
pub fn strip_userinfo_text(t: &str) -> String {
    strip_userinfo(t, &AUTHORITY_IN_TEXT)
}

/// Free text with every url's userinfo removed and every query and fragment, to the next
/// whitespace, replaced by `?[redacted]` / `#[redacted]`. For a raw line no parser
/// understood: nothing in it can be redacted by key, so whatever might hold a credential goes.
pub fn scrub_text(t: &str) -> String {
    QUERY_IN_TEXT.replace_all(&strip_userinfo(t, &AUTHORITY_IN_TEXT), "$1[redacted]").into_owned()
}

/// One decoded value that is not a plain http(s) url: every userinfo removed, and cut at
/// its first `?` or `#` to the end. Not a guess at whether it is a url — prose with a
/// question mark is cut too, which is the price of never guessing wrong the other way.
fn scrub_value(v: &str) -> String {
    let v = strip_userinfo(v, &AUTHORITY_IN_VALUE);
    match v.find(['?', '#']) {
        Some(i) => format!("{}{REDACTED}", &v[..=i]),
        None => v,
    }
}

/// `scrub_url`, failing closed: a value it cannot parse — another scheme, a relative url, a
/// broken one — still loses its userinfo and is cut at its query or fragment.
pub fn scrub_url_strict(raw: &str) -> String {
    if let Some(s) = scrub_url(raw) {
        return s;
    }
    let s = scrub_value(raw);
    s.find(['?', '#']).map_or(s.clone(), |i| s[..i].to_string())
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
        // The first value starts like JSON and is not, so it is the other marker now; what
        // matters here is that `x` after it survives.
        assert_eq!(Value::Object(redact_query("q=%5Bredacted%5D&q=x")), json!({ "q": ["[unredactable]", "x"] }));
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
    fn a_value_that_starts_like_json_and_is_not_fails_closed() {
        // No guessing at whether broken JSON names a secret: an escaped key name or a
        // fullwidth one would get past any such check.
        assert_eq!(Value::Object(redact_query("x=%7Bnope")), json!({ "x": "[unredactable]" }));
        let q = format!("x={}", enc(r#"{"\u0074oken":"s3cret""#));
        assert_eq!(Value::Object(redact_query(&q)), json!({ "x": "[unredactable]" }));
    }

    #[test]
    fn a_url_of_another_scheme_inside_json_is_cut_too() {
        let q = format!("x={}", enc(r#"{"cb":"android-app://com.x/p?token=s3cret"}"#));
        assert_eq!(Value::Object(redact_query(&q)), json!({ "x": { "cb": "android-app://com.x/p?[redacted]" } }));
        assert_eq!(Value::Object(redact_query(&format!("cb={}", enc("myapp://cb?code=s3cret")))), json!({ "cb": "myapp://cb?[redacted]" }));
    }

    #[test]
    fn an_at_sign_in_a_query_does_not_hide_the_query() {
        let got = scrub_text("GET https://h?email=a@b.c&token=s3cret x");
        assert!(!got.contains("s3cret"), "{got}");
        // An `@` and a `?` in one authority cannot be told apart as text — `u:p?w@h` and
        // `h?email=a@b` look alike — so the whole authority goes.
        assert_eq!(scrub_url_strict("myapp://h?email=a@b.c&token=s3cret"), "myapp://[redacted]");
    }

    #[test]
    fn a_question_mark_in_userinfo_drops_the_whole_authority() {
        let got = scrub_text("x https://u:p?w@h.io/p y");
        assert!(!got.contains("u:p") && !got.contains("p?w"), "{got}");
        assert!(!scrub_url_strict("myapp://u:p?w@h/p").contains("u:p"));
    }

    #[test]
    fn a_relative_or_scheme_path_value_loses_its_query() {
        let q = |v: &str| Value::Object(redact_query(&format!("v={}", enc(v))))["v"].clone();
        assert_eq!(q("/cb?token=s3cret"), "/cb?[redacted]");
        assert_eq!(q("//h.io/cb?token=s3cret"), "//h.io/cb?[redacted]");
        assert_eq!(q("mailto:a@b.c?body=s3cret"), "mailto:a@b.c?[redacted]");
        assert_eq!(q("/p#access_token=s3cret"), "/p#[redacted]");
        assert_eq!(q("/plain/path"), "/plain/path");
        // The cost of not guessing what is a url: prose with a question mark is cut too.
        assert_eq!(q("what? really"), "what?[redacted]");
    }

    #[test]
    fn every_url_in_a_value_is_scrubbed_not_only_the_first() {
        let q = |v: &str| Value::Object(redact_query(&format!("v={}", enc(v))))["v"].to_string();
        for v in [
            "https://h/x?next=https://u:pw@h2/p",
            " https://u:pw@h/p",
            "see https://u:pw@h/p",
            "//u:pw@h/p",
            "a://u:pw@h b://v:pw@h",
        ] {
            let got = q(v);
            assert!(!got.contains("pw"), "{v} -> {got}");
        }
        let json = format!("v={}", enc(r#"{"a":"x https://u:pw@h/p","b":"//v:pw@h"}"#));
        assert!(!Value::Object(redact_query(&json)).to_string().contains("pw"));
    }

    #[test]
    fn a_decoded_value_is_cut_at_its_query_whatever_follows() {
        // Percent-decoding puts spaces back, so a whitespace-bounded cut would stop early.
        let q = |v: &str| Value::Object(redact_query(&format!("v={}", enc(v))))["v"].clone();
        assert_eq!(q("/cb?name=John Smith&token=s3cret"), "/cb?[redacted]");
        assert!(!q("myapp://u p:pw@h/x").to_string().contains("pw"));
    }

    #[test]
    fn the_tail_after_an_ambiguous_authority_goes_too() {
        let v = "https://h?email=a@b.c&next=/x&token=s3cret";
        assert!(!scrub_text(&format!("GET {v} x")).contains("s3cret"));
        assert!(!scrub_url_strict(&v.replace("https", "myapp")).contains("s3cret"));
        let q = Value::Object(redact_query(&format!("v={}", enc(&v.replace("https", "myapp"))))).to_string();
        assert!(!q.contains("s3cret"), "{q}");
    }

    #[test]
    fn scrub_url_strict_handles_a_scheme_relative_url() {
        assert_eq!(scrub_url_strict("//u:pw@h/p?x=1"), "//h/p");
    }

    #[test]
    fn scrub_text_does_not_stop_at_a_quote() {
        let got = scrub_text(r#"x /a?q='a'token=s3cret"b"c y https://u"x:p'w@h.io/p z"#);
        assert!(!got.contains("s3cret") && !got.contains("p'w"), "{got}");
        assert!(got.contains("https://h.io/p"), "{got}");
        let got = scrub_text("see /p#access_token=s3cret here");
        assert!(!got.contains("s3cret"), "{got}");
    }

    fn enc(v: &str) -> String {
        url::form_urlencoded::byte_serialize(v.as_bytes()).collect()
    }

    #[test]
    fn a_url_inside_a_json_value_is_scrubbed_too() {
        let q = format!("x={}", enc(r#"{"next":"https://u:pw@x.io/a?sig=1"}"#));
        assert_eq!(Value::Object(redact_query(&q)), json!({ "x": { "next": "https://x.io/a" } }));
    }

    #[test]
    fn json_serde_cannot_read_fails_closed_when_it_names_a_secret() {
        // JSON.parse reads 1e999 as Infinity and the TypeScript client redacts the token;
        // serde_json refuses it. Shipping the raw text would hand over exactly what the
        // other client hides.
        let q = format!("x={}", enc(r#"{"token":"s3cret","n":1e999}"#));
        assert_eq!(Value::Object(redact_query(&q)), json!({ "x": "[unredactable]" }));
        let q = format!("x={}", enc(r#"{"pwd":"s3cret","bad":"\ud800"#));
        assert!(!Value::Object(redact_query(&q)).to_string().contains("s3cret"));
    }

    #[test]
    fn nesting_past_the_cap_becomes_the_marker_and_still_round_trips() {
        let deep = format!("{}{}{}", "[".repeat(40), r#"{"token":"s3cret"}"#, "]".repeat(40));
        let got = Value::Object(redact_query(&format!("x={}", enc(&deep))));
        let text = got.to_string();
        assert!(!text.contains("s3cret"));
        assert!(text.contains("[unredactable]"));
        // Reading it back is what `ship` does with every spool line.
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), got);
    }

    #[test]
    fn nesting_rebuilt_through_strings_is_capped_too() {
        // Each level a JSON string holding the next: a fresh parse per level, so the
        // parser's own limit never sees the total depth.
        // 30 array levels inside each of 5 string levels: about 155 deep in all, past what
        // serde_json will read back, while the escaping (doubled per string level) stays small.
        let mut v = r#"{"token":"s3cret"}"#.to_string();
        for _ in 0..5 {
            let inner = serde_json::to_string(&Value::String(v)).unwrap();
            v = format!("{}{}{}", "[".repeat(30), inner, "]".repeat(30));
        }
        let text = Value::Object(redact_query(&format!("x={}", enc(&v)))).to_string();
        assert!(!text.contains("s3cret"));
        serde_json::from_str::<Value>(&text).unwrap();
    }

    #[test]
    fn scrub_text_removes_queries_and_userinfo_from_free_text() {
        let got = scrub_text(r#"weird GET /x?token=s3cret&a=1 "https://u:pw@h.io/p?k=v" end"#);
        assert!(!got.contains("s3cret") && !got.contains("pw@") && !got.contains("k=v"), "{got}");
        assert!(got.contains("/x?[redacted]"), "{got}");
        assert!(got.contains("https://h.io/p"), "{got}");
    }

    #[test]
    fn scrub_url_strict_cuts_what_scrub_url_cannot_parse() {
        assert_eq!(scrub_url_strict("android-app://com.x/path?token=s3cret"), "android-app://com.x/path");
        assert_eq!(scrub_url_strict("https://x.io/a?sig=1"), "https://x.io/a");
        assert_eq!(scrub_url_strict("https://x.io/a"), "https://x.io/a");
        assert_eq!(scrub_url_strict("ftp://u:pw@h/f#x"), "ftp://h/f");
    }

    #[test]
    fn an_empty_query_is_an_empty_map() {
        assert!(redact_query("").is_empty());
    }
}
