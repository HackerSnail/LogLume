use super::*;
use crate::ai::{chat_url, models_url, read_ai_config, write_ai_config};

#[test]
fn bound_key_cannot_follow_a_new_host_port_scheme_or_tenant() {
    let c = AiConfig {
        base_url: "https://one.example/team/v1".into(),
        api_key: "sample-only".into(),
        ..Default::default()
    };
    let text = write_ai_config("", &c, false).unwrap();
    assert!(text.contains("key_base_url"));
    let alias = "https://ONE.example:443/team/v1/chat/completions";
    assert_eq!(key_for(&c, alias, None).unwrap(), "sample-only");
    for next in [
        "https://two.example/team/v1",
        "https://one.example/team2/v1",
        "http://one.example/team/v1",
        "https://one.example:8443/team/v1",
        "http://127.0.0.1:11434",
    ] {
        assert!(key_for(&c, next, None).is_err());
        assert_eq!(key_for(&c, next, Some("".into())).unwrap(), "");
        assert_eq!(key_for(&c, next, Some("new".into())).unwrap(), "new");
        let edited = text.replacen(
            &format!("base_url = \"{}\"", c.base_url),
            &format!("base_url = \"{next}\""),
            1,
        );
        let hidden = read_ai_config(&edited);
        assert_eq!(hidden.api_key, "");
        assert!(write_ai_config(&edited, &hidden, false).is_err());
        let cleared = write_ai_config(&edited, &hidden, true).unwrap();
        assert!(!cleared.contains("api_key") && !cleared.contains("key_base_url"));
    }
}

#[test]
fn strict_url_and_loopback_rules_use_the_http_parser() {
    for addr in [
        "http://127.0.0.27:9000",
        "http://127.1",
        "http://LOCALHOST",
        "http://[::1]:80/v1",
    ] {
        assert!(is_loopback(addr), "{addr}");
    }
    for addr in [
        "https://127.example.test/v1",
        "https://localhost.example",
        "https://127.0.0.1.example",
        "http://[::2]",
    ] {
        assert!(!is_loopback(addr), "{addr}");
    }
    for addr in [
        "https:///v1",
        "https://api.example:0",
        "http://bad\\path",
        "http://[::1]:65536",
        "https://user:pw@host/v1",
        "https://host/v1?a",
        "http://host/v1#fragment",
        "http://host name",
    ] {
        assert!(validate(addr).is_err(), "{addr}");
    }
}

#[test]
fn preserve_versioned_gateway_and_explicit_routes() {
    assert_eq!(
        chat_url("https://a.example/api/paas/v4"),
        "https://a.example/api/paas/v4/chat/completions"
    );
    assert_eq!(
        models_url("https://a.example/prefix/chat/completions"),
        "https://a.example/prefix/models"
    );
    assert_eq!(
        models_url("https://a.example/"),
        "https://a.example/v1/models"
    );
    assert_eq!(
        chat_url("http://[::1]:11434/v2"),
        "http://[::1]:11434/v2/chat/completions"
    );
}

#[test]
fn destination_must_still_match_before_a_request() {
    let mut c = AiConfig {
        base_url: "https://one.example/v1".into(),
        model: "m".into(),
        ..Default::default()
    };
    let target = Destination {
        base_url: c.base_url.clone(),
        model: c.model.clone(),
    };
    assert!(target.check(&c).is_ok());
    c.model.push('2');
    assert!(target.check(&c).is_err());
    c.model = "m".into();
    c.base_url = "http://127.0.0.1/v1".into();
    assert!(target.check(&c).is_err());
}
