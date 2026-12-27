use axum::Router;

use crate::AppState;

mod chat;
mod direct;
pub(crate) mod mcp;
pub(crate) mod memory_ops;
pub(crate) mod mobile;
mod plugins;
mod state_routes;

pub fn router() -> Router<AppState> {
    Router::new()
        .merge(direct::router())
        .merge(chat::router())
        .merge(state_routes::router())
        .merge(plugins::router())
        .merge(mobile::routes())
        .fallback(direct::fallback)
}
