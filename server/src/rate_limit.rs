//! Per-IP request limit for the HTTP routes.

use axum::{body::Body, http::{HeaderMap, Request}};
use governor::middleware::NoOpMiddleware;
use std::net::IpAddr;
use std::time::Duration;
use tower_governor::{
    governor::GovernorConfigBuilder,
    key_extractor::{KeyExtractor, PeerIpKeyExtractor},
    GovernorError, GovernorLayer,
};

use crate::config::Config;

/// How often IPs that are back at their full quota are forgotten.
const CLEANUP_INTERVAL: Duration = Duration::from_secs(300);

/// The connecting IP or, behind a trusted proxy, the client IP it reports.
#[derive(Clone, Debug)]
pub struct ClientIp {
    trust_proxy: bool,
}

impl KeyExtractor for ClientIp {
    type Key = IpAddr;

    fn extract<T>(&self, req: &Request<T>) -> Result<IpAddr, GovernorError> {
        if self.trust_proxy {
            if let Some(ip) = last_forwarded_for(req.headers()) {
                return Ok(ip);
            }
        }
        PeerIpKeyExtractor.extract(req)
    }
}

/// The last `X-Forwarded-For` entry. The proxy adds that one itself; the
/// entries before it can come from the client.
fn last_forwarded_for(headers: &HeaderMap) -> Option<IpAddr> {
    let value = headers.get_all("x-forwarded-for").iter().next_back()?;
    value.to_str().ok()?.rsplit(',').next()?.trim().parse().ok()
}

/// `rate_limit_burst` requests at once, refilled at `rate_limit_rps` per
/// second. Must be called inside a tokio runtime (it starts a cleanup task).
pub fn layer(config: &Config) -> GovernorLayer<ClientIp, NoOpMiddleware<governor::clock::QuantaInstant>, Body> {
    let governor_config = GovernorConfigBuilder::default()
        // `per_second(n)` would mean one request every n seconds.
        .period(Duration::from_secs(1) / config.rate_limit_rps.max(1))
        .burst_size(config.rate_limit_burst.max(1))
        .key_extractor(ClientIp { trust_proxy: config.trust_proxy })
        .finish()
        .expect("period and burst are not zero");
    let limiter = governor_config.limiter().clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(CLEANUP_INTERVAL).await;
            limiter.retain_recent();
        }
    });
    GovernorLayer::new(governor_config)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{extract::ConnectInfo, http::StatusCode, routing::get, Router};
    use clap::Parser;
    use std::net::SocketAddr;
    use tower::ServiceExt;

    fn app(args: &[&str]) -> Router {
        let config = Config::parse_from([&["hexfield-server"], args].concat());
        Router::new().route("/", get(|| async { "ok" })).layer(layer(&config))
    }

    async fn status(app: &Router, forwarded_for: &str) -> StatusCode {
        let req = Request::builder()
            .uri("/")
            .header("x-forwarded-for", forwarded_for)
            .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 5000))))
            .body(Body::empty())
            .unwrap();
        app.clone().oneshot(req).await.unwrap().status()
    }

    #[tokio::test]
    async fn quota_refills_at_the_configured_rate_per_second() {
        let app = app(&["--rate-limit-rps", "10", "--rate-limit-burst", "1"]);
        assert_eq!(status(&app, "").await, StatusCode::OK);
        assert_eq!(status(&app, "").await, StatusCode::TOO_MANY_REQUESTS);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(status(&app, "").await, StatusCode::OK);
    }

    #[tokio::test]
    async fn behind_a_proxy_each_client_has_its_own_limit() {
        let app = app(&["--rate-limit-rps", "1", "--rate-limit-burst", "1", "--trust-proxy", "true"]);
        assert_eq!(status(&app, "192.0.2.1").await, StatusCode::OK);
        assert_eq!(status(&app, "192.0.2.2").await, StatusCode::OK);
        // A made-up earlier entry does not give the client a new quota.
        assert_eq!(status(&app, "198.51.100.9, 192.0.2.1").await, StatusCode::TOO_MANY_REQUESTS);
    }

    #[tokio::test]
    async fn forwarded_header_is_ignored_without_a_trusted_proxy() {
        let app = app(&["--rate-limit-rps", "1", "--rate-limit-burst", "1"]);
        assert_eq!(status(&app, "192.0.2.1").await, StatusCode::OK);
        assert_eq!(status(&app, "192.0.2.2").await, StatusCode::TOO_MANY_REQUESTS);
    }
}
