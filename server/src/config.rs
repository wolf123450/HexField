use clap::Parser;

#[derive(Parser, Debug, Clone)]
#[command(name = "hexfield-server", about = "HexField rendezvous, signal relay, and discovery server")]
pub struct Config {
    #[arg(long, env = "HEXFIELD_HOST", default_value = "0.0.0.0")]
    pub host: String,
    #[arg(long, env = "HEXFIELD_PORT", default_value_t = 7700)]
    pub port: u16,
    #[arg(long, env = "HEXFIELD_DB_PATH", default_value = "hexfield-server.db")]
    pub db_path: String,
    /// coturn URL, or several separated by commas (for example UDP, plus
    /// `turns:` on port 443 for networks that block UDP).
    #[arg(long, env = "HEXFIELD_TURN_URL", default_value = "")]
    pub turn_url: String,
    #[arg(long, env = "HEXFIELD_TURN_SECRET", default_value = "")]
    pub turn_secret: String,
    /// Cloudflare Realtime TURN key ID; with the API token, preferred over coturn.
    #[arg(long, env = "HEXFIELD_CF_TURN_KEY_ID", default_value = "")]
    pub cf_turn_key_id: String,
    #[arg(long, env = "HEXFIELD_CF_TURN_API_TOKEN", default_value = "", hide_env_values = true)]
    pub cf_turn_api_token: String,
    #[arg(long, env = "HEXFIELD_TURN_TTL", default_value_t = 86400)]
    pub turn_ttl: u64,
    #[arg(long, env = "HEXFIELD_MAX_CONNECTIONS", default_value_t = 5000)]
    pub max_connections: usize,
    #[arg(long, env = "HEXFIELD_RATE_LIMIT_RPS", default_value_t = 30)]
    pub rate_limit_rps: u32,
    #[arg(long, env = "HEXFIELD_RATE_LIMIT_BURST", default_value_t = 60)]
    pub rate_limit_burst: u32,
    /// Take the client IP for rate limiting from the last `X-Forwarded-For`
    /// entry. Enable only behind a reverse proxy, with this port closed to
    /// everyone else: otherwise clients can choose their own IP.
    #[arg(long, env = "HEXFIELD_TRUST_PROXY", default_value_t = false, action = clap::ArgAction::Set)]
    pub trust_proxy: bool,
    #[arg(long, env = "HEXFIELD_WS_MSG_RPS", default_value_t = 50)]
    pub ws_msg_rps: u32,
    /// HMAC key for session tokens. If empty, a random key is generated at
    /// startup and tokens stop working when the server restarts.
    #[arg(long, env = "HEXFIELD_SESSION_SECRET", default_value = "", hide_env_values = true)]
    pub session_secret: String,
    /// Session token lifetime in seconds.
    #[arg(long, env = "HEXFIELD_SESSION_TTL", default_value_t = 86400)]
    pub session_ttl: u64,
}

impl Config {
    pub fn parse_from_env() -> Self { Config::parse() }
    pub fn has_turn(&self) -> bool { !self.turn_urls().is_empty() && !self.turn_secret.is_empty() }
    pub fn turn_urls(&self) -> Vec<String> {
        self.turn_url.split(',').map(str::trim).filter(|u| !u.is_empty()).map(String::from).collect()
    }
    pub fn has_cloudflare_turn(&self) -> bool {
        !self.cf_turn_key_id.is_empty() && !self.cf_turn_api_token.is_empty()
    }
}
