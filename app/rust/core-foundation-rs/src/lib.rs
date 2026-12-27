//! JS bindings for `packages/core/`: generated from the signatures in `port.rs` by rust-anything.
//! Regenerate with `rust-anything refresh` after changing them.

use napi_derive::napi;

pub mod js;
pub mod port;
pub mod wire;

#[allow(unused_imports)]
use serde_json::Value;
pub mod utf16;

fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| (*s).to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".into())
}

#[allow(dead_code)]
fn run<T>(f: impl FnOnce() -> Result<T, String>) -> napi::Result<T> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(result) => result.map_err(napi::Error::from_reason),
        Err(payload) => Err(napi::Error::from_reason(format!(
            "Rust panic: {}",
            panic_message(&*payload)
        ))),
    }
}

/// `snapshotModelContext`.
#[napi(js_name = "snapshotModelContext")]
pub fn snapshot_model_context(model: String) -> napi::Result<String> {
    run(move || {
        let out = port::snapshot_model_context(model)?;
        crate::js::to_json(&out)
    })
}

/// `parseModelContext`.
#[napi(js_name = "parseModelContext")]
pub fn parse_model_context(payload: String, model: String) -> napi::Result<String> {
    run(move || {
        let payload = crate::js::from_json(&payload)?;
        let out = port::parse_model_context(payload, model)?;
        crate::js::to_json(&out)
    })
}

/// `resolveModelContext`.
#[napi(js_name = "resolveModelContext")]
pub fn resolve_model_context(provider: String, fallback: f64) -> napi::Result<String> {
    run(move || {
        let provider = crate::js::from_json(&provider)?;
        let out = port::resolve_model_context(provider, fallback)?;
        crate::js::to_json(&out)
    })
}

/// `withModelContext`.
#[napi(js_name = "withModelContext")]
pub fn with_model_context(provider: String, fallback: f64) -> napi::Result<String> {
    run(move || {
        let provider = crate::js::from_json(&provider)?;
        let out = port::with_model_context(provider, fallback)?;
        crate::js::to_json(&out)
    })
}

/// `isLocalBase`.
#[napi(js_name = "isLocalBase")]
pub fn is_local_base(base_url: String) -> napi::Result<bool> {
    run(move || {
        let out = port::is_local_base(base_url)?;
        Ok(out)
    })
}

/// `endpoint`.
#[napi(js_name = "endpoint")]
pub fn endpoint(provider: String, network: bool) -> napi::Result<String> {
    run(move || {
        let provider = crate::js::from_json(&provider)?;
        let out = port::endpoint(provider, network)?;
        crate::js::to_json(&out)
    })
}

/// `estimateTokens`.
#[napi(js_name = "estimateTokens")]
pub fn estimate_tokens(value: String) -> napi::Result<String> {
    run(move || {
        let out = port::estimate_tokens(value)?;
        crate::js::to_json(&out)
    })
}

/// `messageTokens`.
#[napi(js_name = "messageTokens")]
pub fn message_tokens(message: String) -> napi::Result<f64> {
    run(move || {
        let message = crate::js::from_json(&message)?;
        let out = port::message_tokens(message)?;
        Ok(out)
    })
}

/// `estimateMessagesTokens`.
#[napi(js_name = "estimateMessagesTokens")]
pub fn estimate_messages_tokens(messages: String) -> napi::Result<String> {
    run(move || {
        let messages = crate::js::from_json(&messages)?;
        let out = port::estimate_messages_tokens(messages)?;
        crate::js::to_json(&out)
    })
}

/// `redactText`.
#[napi(js_name = "redactText")]
pub fn redact_text(value: String) -> napi::Result<String> {
    run(move || {
        let out = port::redact_text(value)?;
        Ok(out)
    })
}

/// `classifyTask`.
#[napi(js_name = "classifyTask")]
pub fn classify_task(input: String, options: String) -> napi::Result<String> {
    run(move || {
        let options = crate::js::from_json(&options)?;
        let out = port::classify_task(input, options)?;
        crate::js::to_json(&out)
    })
}

/// `windowOf`.
#[napi(js_name = "windowOf")]
pub fn window_of(provider: String, baseline: f64) -> napi::Result<f64> {
    run(move || {
        let provider = crate::js::from_json(&provider)?;
        let out = port::window_of(provider, baseline)?;
        Ok(out)
    })
}

/// `scoreProvider`.
#[napi(js_name = "scoreProvider")]
pub fn score_provider(provider: String, task: String, stat: String) -> napi::Result<String> {
    run(move || {
        let provider = crate::js::from_json(&provider)?;
        let task = crate::js::from_json(&task)?;
        let stat = crate::js::from_json(&stat)?;
        let out = port::score_provider(provider, task, stat)?;
        crate::js::to_json(&out)
    })
}

/// `rankProviders`.
#[napi(js_name = "rankProviders")]
pub fn rank_providers(providers: String, task: String, stats: String) -> napi::Result<String> {
    run(move || {
        let providers = crate::js::from_json(&providers)?;
        let task = crate::js::from_json(&task)?;
        let stats = crate::js::from_json(&stats)?;
        let out = port::rank_providers(providers, task, stats)?;
        crate::js::to_json(&out)
    })
}

/// `describeTask`.
#[napi(js_name = "describeTask")]
pub fn describe_task(task: String) -> napi::Result<String> {
    run(move || {
        let task = crate::js::from_json(&task)?;
        let out = port::describe_task(task)?;
        Ok(out)
    })
}

/// `terms`.
#[napi(js_name = "terms")]
pub fn terms(value: String) -> napi::Result<Vec<String>> {
    run(move || {
        let out = port::terms(value)?;
        Ok(out)
    })
}

/// `isAutoRouteEndpoint`.
#[napi(js_name = "isAutoRouteEndpoint")]
pub fn is_auto_route_endpoint(provider: String) -> napi::Result<String> {
    run(move || {
        let provider = crate::js::from_json(&provider)?;
        let out = port::is_auto_route_endpoint(provider)?;
        crate::js::to_json(&out)
    })
}

/// `text`.
#[napi(js_name = "text")]
pub fn text(value: String, name: String, max: Option<f64>) -> napi::Result<String> {
    run(move || {
        let value = crate::js::from_json(&value)?;
        let out = port::text(value, name, max)?;
        Ok(out)
    })
}

/// `plainText`.
#[napi(js_name = "plainText")]
pub fn plain_text(content: String) -> napi::Result<String> {
    run(move || {
        let content = crate::js::from_json(&content)?;
        let out = port::plain_text(content)?;
        Ok(out)
    })
}

/// `number`.
#[napi(js_name = "number")]
pub fn number(value: String, name: String, min: f64, max: f64) -> napi::Result<f64> {
    run(move || {
        let value = crate::js::from_json(&value)?;
        let out = port::number(value, name, min, max)?;
        Ok(out)
    })
}

/// `diffWorkflow`.
#[napi(js_name = "diffWorkflow")]
pub fn diff_workflow(from: String, to: String) -> napi::Result<String> {
    run(move || {
        let from = crate::js::from_json(&from)?;
        let to = crate::js::from_json(&to)?;
        let out = port::diff_workflow(from, to)?;
        crate::js::to_json(&out)
    })
}

// ---- the binary wire ------------------------------------------------------------------------

type WireBuffers = (
    napi::bindgen_prelude::Uint8Array,
    napi::bindgen_prelude::Uint8Array,
    napi::bindgen_prelude::Uint32Array,
);

thread_local! {
    static WIRE: std::cell::RefCell<Option<WireBuffers>> = const { std::cell::RefCell::new(None) };
    static PENDING: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
    static SCRATCH: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Registers the argument, result and argument-length buffers `index.cjs` uses.
#[napi(js_name = "rustAnythingWireInit")]
pub fn rust_anything_wire_init(
    input: napi::bindgen_prelude::Uint8Array,
    output: napi::bindgen_prelude::Uint8Array,
    len: napi::bindgen_prelude::Uint32Array,
) {
    WIRE.with(|w| *w.borrow_mut() = Some((input, output, len)));
}

/// Copies a result that did not fit into the (now larger) result buffer.
#[napi(js_name = "rustAnythingWireFlush")]
pub fn rust_anything_wire_flush() -> f64 {
    let bytes = PENDING.with(|p| std::mem::take(&mut *p.borrow_mut()));
    WIRE.with(|w| {
        let mut w = w.borrow_mut();
        let Some((_, output, _)) = w.as_mut() else {
            return -1.0;
        };
        // SAFETY: the call is synchronous; JS does not touch `output` until it returns.
        let out = unsafe { output.as_mut() };
        let n = bytes.len().min(out.len());
        out[..n].copy_from_slice(&bytes[..n]);
        n as f64
    })
}

/// Reads the argument bytes (`wLen[0]` of them), runs `f`, and writes its result; a negative
/// return is the size of a result that did not fit, kept for `rustAnythingWireFlush`.
fn wire_io(
    f: impl FnOnce(&mut wire::Reader, &mut wire::Writer) -> Result<(), String>,
) -> napi::Result<f64> {
    WIRE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let Some((input, output, len)) = guard.as_mut() else {
            return Err(napi::Error::from_reason(
                "rust-anything: the wire buffers are not registered",
            ));
        };
        let len = (len.first().copied().unwrap_or(0) as usize).min(input.len());
        let mut w = wire::Writer(SCRATCH.with(|s| std::mem::take(&mut *s.borrow_mut())));
        w.0.clear();
        let result = run(|| f(&mut wire::Reader::new(&input[..len]), &mut w));
        let keep = |w: wire::Writer| SCRATCH.with(|s| *s.borrow_mut() = w.0);
        match result {
            // A result of another shape than the TS type: JS runs the call through JSON.
            Err(e) if e.reason.starts_with(wire::MISMATCH) => {
                keep(w);
                return Ok(f64::NAN);
            }
            Err(e) => {
                keep(w);
                let mut m = wire::Writer::default();
                m.string16(&e.reason);
                // SAFETY: the call is synchronous; JS does not touch `output` until it returns.
                let out = unsafe { output.as_mut() };
                if m.0.len() > out.len() {
                    return Err(e);
                }
                out[..m.0.len()].copy_from_slice(&m.0);
                return Ok(f64::INFINITY);
            }
            Ok(()) => {}
        }
        // SAFETY: the call is synchronous; JS does not touch `output` until it returns.
        let out = unsafe { output.as_mut() };
        let n = w.0.len();
        if n > out.len() {
            PENDING.with(|p| *p.borrow_mut() = w.0);
            return Ok(-(n as f64));
        }
        out[..n].copy_from_slice(&w.0);
        keep(w);
        Ok(n as f64)
    })
}

static S_SNAPSHOT_MODEL_CONTEXT_OUT: wire::Schema = wire::Schema::OptJs(&wire::Schema::Obj(&[
    ("contextWindow", wire::Schema::Num),
    ("source", wire::Schema::Dyn),
    ("sourceLabel", wire::Schema::Str16),
    ("sourceUrl", wire::Schema::Str16),
    ("asOf", wire::Schema::Str16),
]));

/// `snapshotModelContext` over the binary wire.
#[napi(js_name = "snapshotModelContextWire")]
pub fn snapshot_model_context_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let model: String = r.string16()?;
        let out = &port::snapshot_model_context(model)?;
        match out {
            Some(x0) => {
                w.tag(1);
                wire::write_value(w, x0, S_SNAPSHOT_MODEL_CONTEXT_OUT.inner())?;
            }
            None => w.tag(2),
        }
        Ok(())
    })
}

static S_PARSE_MODEL_CONTEXT_0: wire::Schema = wire::Schema::Dyn;
static S_PARSE_MODEL_CONTEXT_OUT: wire::Schema = wire::Schema::OptJs(&wire::Schema::Obj(&[
    ("contextWindow", wire::Schema::Num),
    ("source", wire::Schema::Dyn),
    ("sourceLabel", wire::Schema::Str16),
    ("sourceUrl", wire::Schema::Str16),
    ("asOf", wire::Schema::Str16),
]));

/// `parseModelContext` over the binary wire.
#[napi(js_name = "parseModelContextWire")]
pub fn parse_model_context_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let payload: serde_json::Value = wire::read_value(r, &S_PARSE_MODEL_CONTEXT_0)?;
        let model: String = r.string16()?;
        let out = &port::parse_model_context(payload, model)?;
        match out {
            Some(x0) => {
                w.tag(1);
                wire::write_value(w, x0, S_PARSE_MODEL_CONTEXT_OUT.inner())?;
            }
            None => w.tag(2),
        }
        Ok(())
    })
}

static S_RESOLVE_MODEL_CONTEXT_0: wire::Schema = wire::Schema::Dyn;
static S_RESOLVE_MODEL_CONTEXT_OUT: wire::Schema = wire::Schema::Dyn;

/// `resolveModelContext` over the binary wire.
#[napi(js_name = "resolveModelContextWire")]
pub fn resolve_model_context_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let provider: serde_json::Value = wire::read_value(r, &S_RESOLVE_MODEL_CONTEXT_0)?;
        let fallback: f64 = r.f64()?;
        let out = &port::resolve_model_context(provider, fallback)?;
        wire::write_value(w, out, &S_RESOLVE_MODEL_CONTEXT_OUT)?;
        Ok(())
    })
}

static S_WITH_MODEL_CONTEXT_0: wire::Schema = wire::Schema::Dyn;
static S_WITH_MODEL_CONTEXT_OUT: wire::Schema = wire::Schema::Dyn;

/// `withModelContext` over the binary wire.
#[napi(js_name = "withModelContextWire")]
pub fn with_model_context_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let provider: serde_json::Value = wire::read_value(r, &S_WITH_MODEL_CONTEXT_0)?;
        let fallback: f64 = r.f64()?;
        let out = &port::with_model_context(provider, fallback)?;
        wire::write_value(w, out, &S_WITH_MODEL_CONTEXT_OUT)?;
        Ok(())
    })
}

/// `isLocalBase` over the binary wire.
#[napi(js_name = "isLocalBaseWire")]
pub fn is_local_base_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let base_url: String = r.string16()?;
        let out = &port::is_local_base(base_url)?;
        w.bool(*out);
        Ok(())
    })
}

static S_ENDPOINT_0: wire::Schema = wire::Schema::Dyn;
static S_ENDPOINT_OUT: wire::Schema = wire::Schema::Dyn;

/// `endpoint` over the binary wire.
#[napi(js_name = "endpointWire")]
pub fn endpoint_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let provider: serde_json::Value = wire::read_value(r, &S_ENDPOINT_0)?;
        let network: bool = r.bool()?;
        let out = &port::endpoint(provider, network)?;
        wire::write_value(w, out, &S_ENDPOINT_OUT)?;
        Ok(())
    })
}

static S_ESTIMATE_TOKENS_OUT: wire::Schema = wire::Schema::Dyn;

/// `estimateTokens` over the binary wire.
#[napi(js_name = "estimateTokensWire")]
pub fn estimate_tokens_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let value: String = r.string16()?;
        let out = &port::estimate_tokens(value)?;
        wire::write_value(w, out, &S_ESTIMATE_TOKENS_OUT)?;
        Ok(())
    })
}

static S_MESSAGE_TOKENS_0: wire::Schema = wire::Schema::Dyn;

/// `messageTokens` over the binary wire.
#[napi(js_name = "messageTokensWire")]
pub fn message_tokens_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let message: serde_json::Value = wire::read_value(r, &S_MESSAGE_TOKENS_0)?;
        let out = &port::message_tokens(message)?;
        w.f64(*out);
        Ok(())
    })
}

static S_ESTIMATE_MESSAGES_TOKENS_0: wire::Schema = wire::Schema::List(&wire::Schema::Obj(&[
    ("role", wire::Schema::Str16),
    ("content", wire::Schema::Dyn),
    (
        "tool_calls",
        wire::Schema::OptJs(&wire::Schema::List(&wire::Schema::Obj(&[
            ("id", wire::Schema::Str16),
            ("type", wire::Schema::Str16),
            (
                "function",
                wire::Schema::Obj(&[
                    ("name", wire::Schema::Str16),
                    ("arguments", wire::Schema::Str16),
                ]),
            ),
        ]))),
    ),
    ("tool_call_id", wire::Schema::OptJs(&wire::Schema::Str16)),
]));
static S_ESTIMATE_MESSAGES_TOKENS_OUT: wire::Schema = wire::Schema::Dyn;

/// `estimateMessagesTokens` over the binary wire.
#[napi(js_name = "estimateMessagesTokensWire")]
pub fn estimate_messages_tokens_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let messages: Vec<serde_json::Value> =
            r.list(|r| wire::read_value(r, S_ESTIMATE_MESSAGES_TOKENS_0.inner()))?;
        let out = &port::estimate_messages_tokens(messages)?;
        wire::write_value(w, out, &S_ESTIMATE_MESSAGES_TOKENS_OUT)?;
        Ok(())
    })
}

/// `redactText` over the binary wire.
#[napi(js_name = "redactTextWire")]
pub fn redact_text_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let value: String = r.string16()?;
        let out = &port::redact_text(value)?;
        w.string16(out);
        Ok(())
    })
}

static S_CLASSIFY_TASK_OUT: wire::Schema = wire::Schema::Obj(&[
    ("kind", wire::Schema::Str16),
    ("executionMode", wire::Schema::Str16),
    ("difficulty", wire::Schema::Num),
    ("needsTools", wire::Schema::Bool),
    ("needsFreshInfo", wire::Schema::Bool),
    ("needsImage", wire::Schema::Bool),
    ("needsVision", wire::Schema::Bool),
    ("needsDocs", wire::Schema::Bool),
    ("tokens", wire::Schema::Num),
    ("baselineWindow", wire::Schema::Num),
    ("reasons", wire::Schema::List(&wire::Schema::Str16)),
]);

/// `classifyTask` over the binary wire.
#[napi(js_name = "classifyTaskWire")]
pub fn classify_task_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let input: String = r.string16()?;
        let options: Option<serde_json::Value> = wire::read_dyn_opt(r)?;
        let out = &port::classify_task(input, options)?;
        wire::write_value(w, out, &S_CLASSIFY_TASK_OUT)?;
        Ok(())
    })
}

static S_WINDOW_OF_0: wire::Schema = wire::Schema::Dyn;

/// `windowOf` over the binary wire.
#[napi(js_name = "windowOfWire")]
pub fn window_of_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let provider: serde_json::Value = wire::read_value(r, &S_WINDOW_OF_0)?;
        let baseline: f64 = r.f64()?;
        let out = &port::window_of(provider, baseline)?;
        w.f64(*out);
        Ok(())
    })
}

static S_SCORE_PROVIDER_0: wire::Schema = wire::Schema::Dyn;
static S_SCORE_PROVIDER_1: wire::Schema = wire::Schema::Dyn;
static S_SCORE_PROVIDER_OUT: wire::Schema = wire::Schema::Obj(&[
    ("score", wire::Schema::Num),
    ("notes", wire::Schema::List(&wire::Schema::Str16)),
]);

/// `scoreProvider` over the binary wire.
#[napi(js_name = "scoreProviderWire")]
pub fn score_provider_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let provider: serde_json::Value = wire::read_value(r, &S_SCORE_PROVIDER_0)?;
        let task: serde_json::Value = wire::read_value(r, &S_SCORE_PROVIDER_1)?;
        let stat: Option<serde_json::Value> = wire::read_dyn_opt(r)?;
        let out = &port::score_provider(provider, task, stat)?;
        wire::write_value(w, out, &S_SCORE_PROVIDER_OUT)?;
        Ok(())
    })
}

static S_RANK_PROVIDERS_0: wire::Schema = wire::Schema::List(&wire::Schema::Dyn);
static S_RANK_PROVIDERS_1: wire::Schema = wire::Schema::Dyn;
static S_RANK_PROVIDERS_OUT: wire::Schema = wire::Schema::List(&wire::Schema::Obj(&[
    ("provider", wire::Schema::Dyn),
    ("score", wire::Schema::Num),
    ("notes", wire::Schema::List(&wire::Schema::Str16)),
]));

/// `rankProviders` over the binary wire.
#[napi(js_name = "rankProvidersWire")]
pub fn rank_providers_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let providers: Vec<serde_json::Value> =
            r.list(|r| wire::read_value(r, S_RANK_PROVIDERS_0.inner()))?;
        let task: serde_json::Value = wire::read_value(r, &S_RANK_PROVIDERS_1)?;
        let stats: Option<serde_json::Value> = wire::read_dyn_opt(r)?;
        let out = &port::rank_providers(providers, task, stats)?;
        w.tag(1);
        w.count(out.len());
        for x0 in out.iter() {
            wire::write_value(w, x0, S_RANK_PROVIDERS_OUT.inner())?;
        }
        Ok(())
    })
}

static S_DESCRIBE_TASK_0: wire::Schema = wire::Schema::Dyn;

/// `describeTask` over the binary wire.
#[napi(js_name = "describeTaskWire")]
pub fn describe_task_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let task: serde_json::Value = wire::read_value(r, &S_DESCRIBE_TASK_0)?;
        let out = &port::describe_task(task)?;
        w.string16(out);
        Ok(())
    })
}

/// `terms` over the binary wire.
#[napi(js_name = "termsWire")]
pub fn terms_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let value: String = r.string16()?;
        let out = &port::terms(value)?;
        w.tag(1);
        w.count(out.len());
        for x0 in out.iter() {
            w.string16(x0);
        }
        Ok(())
    })
}

static S_IS_AUTO_ROUTE_ENDPOINT_0: wire::Schema = wire::Schema::Dyn;
static S_IS_AUTO_ROUTE_ENDPOINT_OUT: wire::Schema = wire::Schema::Dyn;

/// `isAutoRouteEndpoint` over the binary wire.
#[napi(js_name = "isAutoRouteEndpointWire")]
pub fn is_auto_route_endpoint_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let provider: serde_json::Value = wire::read_value(r, &S_IS_AUTO_ROUTE_ENDPOINT_0)?;
        let out = &port::is_auto_route_endpoint(provider)?;
        wire::write_value(w, out, &S_IS_AUTO_ROUTE_ENDPOINT_OUT)?;
        Ok(())
    })
}

static S_TEXT_0: wire::Schema = wire::Schema::Dyn;

/// `text` over the binary wire.
#[napi(js_name = "textWire")]
pub fn text_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let value: serde_json::Value = wire::read_value(r, &S_TEXT_0)?;
        let name: String = r.string16()?;
        let max: Option<f64> = r.opt_js(|r| r.f64())?;
        let out = &port::text(value, name, max)?;
        w.string16(out);
        Ok(())
    })
}

static S_PLAIN_TEXT_0: wire::Schema = wire::Schema::Dyn;

/// `plainText` over the binary wire.
#[napi(js_name = "plainTextWire")]
pub fn plain_text_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let content: serde_json::Value = wire::read_value(r, &S_PLAIN_TEXT_0)?;
        let out = &port::plain_text(content)?;
        w.string16(out);
        Ok(())
    })
}

static S_NUMBER_0: wire::Schema = wire::Schema::Dyn;

/// `number` over the binary wire.
#[napi(js_name = "numberWire")]
pub fn number_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let value: serde_json::Value = wire::read_value(r, &S_NUMBER_0)?;
        let name: String = r.string16()?;
        let min: f64 = r.f64()?;
        let max: f64 = r.f64()?;
        let out = &port::number(value, name, min, max)?;
        w.f64(*out);
        Ok(())
    })
}

static S_DIFF_WORKFLOW_0: wire::Schema = wire::Schema::Dyn;
static S_DIFF_WORKFLOW_1: wire::Schema = wire::Schema::Dyn;
static S_DIFF_WORKFLOW_OUT: wire::Schema = wire::Schema::List(&wire::Schema::Obj(&[
    ("kind", wire::Schema::Str16),
    ("label", wire::Schema::Str16),
    ("detail", wire::Schema::Str16),
]));

/// `diffWorkflow` over the binary wire.
#[napi(js_name = "diffWorkflowWire")]
pub fn diff_workflow_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let from: serde_json::Value = wire::read_value(r, &S_DIFF_WORKFLOW_0)?;
        let to: serde_json::Value = wire::read_value(r, &S_DIFF_WORKFLOW_1)?;
        let out = &port::diff_workflow(from, to)?;
        w.tag(1);
        w.count(out.len());
        for x0 in out.iter() {
            wire::write_value(w, x0, S_DIFF_WORKFLOW_OUT.inner())?;
        }
        Ok(())
    })
}
