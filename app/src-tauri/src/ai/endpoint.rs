//! Tie saved credentials, destination checks and URL construction to the
//! actual HTTP parser. Never infer loopback from a string prefix.
use super::AiConfig;
use crate::dto::IpcError;
use reqwest::Url;
use serde::Deserialize;
use std::net::IpAddr;

fn invalid(detail: &str) -> IpcError {
    IpcError::new("ai_bad_url", detail)
}

fn parse(base: &str) -> Result<Url, IpcError> {
    let authority = base
        .strip_prefix("http://")
        .or_else(|| base.strip_prefix("https://"))
        .ok_or_else(|| invalid("接口地址必须以 http:// 或 https:// 开头"))?
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    if authority.is_empty() || authority.starts_with(':') {
        return Err(invalid("接口地址无效，缺少主机名"));
    }
    if base.contains('\\') || base.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(invalid("接口地址不能包含空白、控制字符或反斜线"));
    }
    let url = Url::parse(base).map_err(|_| invalid("接口地址无效，请检查主机名和端口"))?;
    if !url.has_host() || url.port() == Some(0) {
        return Err(invalid("接口地址无效，请检查主机名和端口"));
    }
    if authority.contains('@')
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid(
            "接口地址只支持主机、端口和路径，凭据请填入 API Key",
        ));
    }
    Ok(url)
}

pub(super) fn validate(base: &str) -> Result<(), IpcError> {
    parse(base).map(|_| ())
}

pub(super) fn is_loopback(base: &str) -> bool {
    let Ok(url) = parse(base) else {
        return false;
    };
    let host = url.host_str().unwrap_or("").trim_matches(['[', ']']);
    host == "localhost" || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// Preserve explicit gateway versions (including the built-in /paas/v4)
/// and completed routes. Unversioned roots keep the existing /v1 default.
pub(super) fn api_root(base: &str) -> Option<String> {
    let url = parse(base).ok()?;
    let path = url.path().trim_end_matches('/');
    let explicit = path
        .strip_suffix("/chat/completions")
        .or_else(|| path.strip_suffix("/models"));
    let path = explicit.unwrap_or(path).trim_end_matches('/');
    let versioned = path.split('/').any(|s| {
        s.strip_prefix('v')
            .is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_digit()))
    });
    let origin = url.origin().ascii_serialization();
    let suffix = if explicit.is_some() || versioned {
        ""
    } else {
        "/v1"
    };
    Some(format!("{origin}{path}{suffix}"))
}

pub(super) fn same(a: &str, b: &str) -> bool {
    a == b || api_root(a).is_some_and(|x| api_root(b).as_deref() == Some(&x))
}

pub(super) fn key_for(
    current: &AiConfig,
    next: &str,
    typed: Option<String>,
) -> Result<String, IpcError> {
    match typed {
        Some(value) => Ok(value.trim().to_owned()),
        None if current.api_key.is_empty() || same(&current.base_url, next) => {
            Ok(current.api_key.clone())
        }
        None => Err(IpcError::new(
            "invalid_argument",
            "接口地址已变化，请填写新 Key 或勾选清除旧 Key",
        )),
    }
}

/// Submitted with every outbound call. A settings change between preview
/// and invoke cannot reroute a conversation or a connection test.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Destination {
    base_url: String,
    model: String,
}

impl Destination {
    pub(super) fn check(&self, cfg: &AiConfig) -> Result<(), IpcError> {
        if self.base_url != cfg.base_url || self.model != cfg.model {
            return Err(IpcError::new(
                "conflict",
                "AI 接口或模型已变化，未发送，请重新打开设置核对",
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
