//! JS bindings for `packages/context/`: generated from the signatures in `port.rs` by rust-anything.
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

/// `ceilingOf`.
#[napi(js_name = "ceilingOf")]
pub fn ceiling_of(window: f64, policy: String) -> napi::Result<f64> {
    run(move || {
        let policy = crate::js::from_json(&policy)?;
        let out = port::ceiling_of(window, policy)?;
        Ok(out)
    })
}

/// `allowanceOf`.
#[napi(js_name = "allowanceOf")]
pub fn allowance_of(ceiling: f64, policy: String, name: String) -> napi::Result<f64> {
    run(move || {
        let policy = crate::js::from_json(&policy)?;
        let out = port::allowance_of(ceiling, policy, name)?;
        Ok(out)
    })
}

/// `classify`.
#[napi(js_name = "classify")]
pub fn classify(messages: String) -> napi::Result<String> {
    run(move || {
        let messages = crate::js::from_json(&messages)?;
        let out = port::classify(messages)?;
        crate::js::to_json(&out)
    })
}

/// `measure`.
#[napi(js_name = "measure")]
pub fn measure(
    messages: String,
    tools_tokens: f64,
    window: f64,
    policy: String,
    actions: String,
) -> napi::Result<String> {
    run(move || {
        let messages = crate::js::from_json(&messages)?;
        let policy = crate::js::from_json(&policy)?;
        let actions = crate::js::from_json(&actions)?;
        let out = port::measure(messages, tools_tokens, window, policy, actions)?;
        crate::js::to_json(&out)
    })
}

/// `overBudget`.
#[napi(js_name = "overBudget")]
pub fn over_budget(report: String) -> napi::Result<String> {
    run(move || {
        let report = crate::js::from_json(&report)?;
        let out = port::over_budget(report)?;
        crate::js::to_json(&out)
    })
}

/// `pruneToolResults`.
#[napi(js_name = "pruneToolResults")]
pub fn prune_tool_results(
    messages: String,
    keep: Option<f64>,
    protect: Option<f64>,
) -> napi::Result<String> {
    run(move || {
        let messages = crate::js::from_json(&messages)?;
        let out = port::prune_tool_results(messages, keep, protect)?;
        crate::js::to_json(&out)
    })
}

/// `extractRetention`.
#[napi(js_name = "extractRetention")]
pub fn extract_retention(messages: String, options: String) -> napi::Result<String> {
    run(move || {
        let messages = crate::js::from_json(&messages)?;
        let options = crate::js::from_json(&options)?;
        let out = port::extract_retention(messages, options)?;
        crate::js::to_json(&out)
    })
}

/// `mergeRetention`.
#[napi(js_name = "mergeRetention")]
pub fn merge_retention(previous: String, next: String) -> napi::Result<String> {
    run(move || {
        let previous = crate::js::from_json(&previous)?;
        let next = crate::js::from_json(&next)?;
        let out = port::merge_retention(previous, next)?;
        crate::js::to_json(&out)
    })
}

/// `isRetentionEmpty`.
#[napi(js_name = "isRetentionEmpty")]
pub fn is_retention_empty(retention: String) -> napi::Result<String> {
    run(move || {
        let retention = crate::js::from_json(&retention)?;
        let out = port::is_retention_empty(retention)?;
        crate::js::to_json(&out)
    })
}

/// `renderRetention`.
#[napi(js_name = "renderRetention")]
pub fn render_retention(retention: String, round: f64, refs: Vec<String>) -> napi::Result<String> {
    run(move || {
        let retention = crate::js::from_json(&retention)?;
        let out = port::render_retention(retention, round, refs)?;
        Ok(out)
    })
}

/// `probeItems`.
#[napi(js_name = "probeItems")]
pub fn probe_items(dropped: String) -> napi::Result<String> {
    run(move || {
        let dropped = crate::js::from_json(&dropped)?;
        let out = port::probe_items(dropped)?;
        crate::js::to_json(&out)
    })
}

/// `probeCheck`.
#[napi(js_name = "probeCheck")]
pub fn probe_check(items: String, text: String, floor: f64) -> napi::Result<String> {
    run(move || {
        let items = crate::js::from_json(&items)?;
        let out = port::probe_check(items, text, floor)?;
        crate::js::to_json(&out)
    })
}

/// `ensureSafety`.
#[napi(js_name = "ensureSafety")]
pub fn ensure_safety(injection: Vec<String>, safety: String) -> napi::Result<String> {
    run(move || {
        let out = port::ensure_safety(injection, safety)?;
        crate::js::to_json(&out)
    })
}

/// `govern`.
#[napi(js_name = "govern")]
pub fn govern(input: String) -> napi::Result<String> {
    run(move || {
        let input = crate::js::from_json(&input)?;
        let out = port::govern(input)?;
        crate::js::to_json(&out)
    })
}

/// `composePrefix`.
#[napi(js_name = "composePrefix")]
pub fn compose_prefix(input: String) -> napi::Result<String> {
    run(move || {
        let input = crate::js::from_json(&input)?;
        let out = port::compose_prefix(input)?;
        Ok(out)
    })
}

/// `composeSafety`.
#[napi(js_name = "composeSafety")]
pub fn compose_safety(input: String) -> napi::Result<String> {
    run(move || {
        let input = crate::js::from_json(&input)?;
        let out = port::compose_safety(input)?;
        Ok(out)
    })
}

/// `composeInjection`.
#[napi(js_name = "composeInjection")]
pub fn compose_injection(input: String, compacted: Option<String>) -> napi::Result<Vec<String>> {
    run(move || {
        let input = crate::js::from_json(&input)?;
        let out = port::compose_injection(input, compacted)?;
        Ok(out)
    })
}

/// `joinInjection`.
#[napi(js_name = "joinInjection")]
pub fn join_injection(paragraphs: Vec<String>) -> napi::Result<String> {
    run(move || {
        let out = port::join_injection(paragraphs)?;
        Ok(out)
    })
}

/// `droppableRank`.
#[napi(js_name = "droppableRank")]
pub fn droppable_rank(paragraph: String) -> napi::Result<napi::bindgen_prelude::Either<f64, ()>> {
    run(move || {
        let out = port::droppable_rank(paragraph)?;
        Ok(out.map_or(
            napi::bindgen_prelude::Either::B(()),
            napi::bindgen_prelude::Either::A,
        ))
    })
}

/// `shrinkInjection`.
#[napi(js_name = "shrinkInjection")]
pub fn shrink_injection(paragraphs: Vec<String>) -> napi::Result<String> {
    run(move || {
        let out = port::shrink_injection(paragraphs)?;
        crate::js::to_json(&out)
    })
}

/// `cacheHint`.
#[napi(js_name = "cacheHint")]
pub fn cache_hint(mode: String) -> napi::Result<String> {
    run(move || {
        let out = port::cache_hint(mode)?;
        crate::js::to_json(&out)
    })
}

/// `normalizePolicy`.
#[napi(js_name = "normalizePolicy")]
pub fn normalize_policy(value: String) -> napi::Result<String> {
    run(move || {
        let value = crate::js::from_json(&value)?;
        let out = port::normalize_policy(value)?;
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

static S_CEILING_OF_1: wire::Schema = wire::Schema::Dyn;

/// `ceilingOf` over the binary wire.
#[napi(js_name = "ceilingOfWire")]
pub fn ceiling_of_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let window: f64 = r.f64()?;
        let policy: serde_json::Value = wire::read_value(r, &S_CEILING_OF_1)?;
        let out = &port::ceiling_of(window, policy)?;
        w.f64(*out);
        Ok(())
    })
}

static S_ALLOWANCE_OF_1: wire::Schema = wire::Schema::Dyn;

/// `allowanceOf` over the binary wire.
#[napi(js_name = "allowanceOfWire")]
pub fn allowance_of_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let ceiling: f64 = r.f64()?;
        let policy: serde_json::Value = wire::read_value(r, &S_ALLOWANCE_OF_1)?;
        let name: String = r.string16()?;
        let out = &port::allowance_of(ceiling, policy, name)?;
        w.f64(*out);
        Ok(())
    })
}

static S_CLASSIFY_0: wire::Schema = wire::Schema::List(&wire::Schema::Obj(&[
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
static S_CLASSIFY_OUT: wire::Schema = wire::Schema::Map16(&wire::Schema::List(&wire::Schema::Num));

/// `classify` over the binary wire.
#[napi(js_name = "classifyWire")]
pub fn classify_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let messages: Vec<serde_json::Value> =
            r.list(|r| wire::read_value(r, S_CLASSIFY_0.inner()))?;
        let out = &port::classify(messages)?;
        wire::write_value(w, out, &S_CLASSIFY_OUT)?;
        Ok(())
    })
}

static S_MEASURE_0: wire::Schema = wire::Schema::List(&wire::Schema::Obj(&[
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
static S_MEASURE_3: wire::Schema = wire::Schema::Dyn;
static S_MEASURE_OUT: wire::Schema = wire::Schema::Obj(&[
    ("window", wire::Schema::Num),
    ("ceiling", wire::Schema::Num),
    ("tokens", wire::Schema::Num),
    ("estimatedTokens", wire::Schema::Num),
    ("tools", wire::Schema::Num),
    ("ratio", wire::Schema::Num),
    ("overflow", wire::Schema::Num),
    (
        "blocks",
        wire::Schema::List(&wire::Schema::Obj(&[
            ("name", wire::Schema::Str16),
            ("label", wire::Schema::Str16),
            ("quota", wire::Schema::Num),
            ("allowance", wire::Schema::Num),
            ("tokens", wire::Schema::Num),
            (
                "items",
                wire::Schema::List(&wire::Schema::Obj(&[
                    ("label", wire::Schema::Str16),
                    ("tokens", wire::Schema::Num),
                    ("ref", wire::Schema::Str16),
                ])),
            ),
        ])),
    ),
    ("actions", wire::Schema::List(&wire::Schema::Str16)),
    ("cache", wire::Schema::Str16),
    ("estimated", wire::Schema::Bool),
]);

/// `measure` over the binary wire.
#[napi(js_name = "measureWire")]
pub fn measure_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let messages: Vec<serde_json::Value> =
            r.list(|r| wire::read_value(r, S_MEASURE_0.inner()))?;
        let tools_tokens: f64 = r.f64()?;
        let window: f64 = r.f64()?;
        let policy: serde_json::Value = wire::read_value(r, &S_MEASURE_3)?;
        let actions: Option<Vec<String>> = r.opt_js(|r| r.list(|r| r.string16()))?;
        let out = &port::measure(messages, tools_tokens, window, policy, actions)?;
        wire::write_value(w, out, &S_MEASURE_OUT)?;
        Ok(())
    })
}

static S_OVER_BUDGET_0: wire::Schema = wire::Schema::Dyn;
static S_OVER_BUDGET_OUT: wire::Schema = wire::Schema::Dyn;

/// `overBudget` over the binary wire.
#[napi(js_name = "overBudgetWire")]
pub fn over_budget_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let report: serde_json::Value = wire::read_value(r, &S_OVER_BUDGET_0)?;
        let out = &port::over_budget(report)?;
        wire::write_value(w, out, &S_OVER_BUDGET_OUT)?;
        Ok(())
    })
}

static S_PRUNE_TOOL_RESULTS_0: wire::Schema = wire::Schema::List(&wire::Schema::Obj(&[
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
static S_PRUNE_TOOL_RESULTS_OUT: wire::Schema = wire::Schema::Obj(&[
    ("count", wire::Schema::Num),
    ("freed", wire::Schema::Num),
    ("protected", wire::Schema::Num),
    ("calls", wire::Schema::Num),
]);

/// `pruneToolResults` over the binary wire.
#[napi(js_name = "pruneToolResultsWire")]
pub fn prune_tool_results_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let messages: Vec<serde_json::Value> =
            r.list(|r| wire::read_value(r, S_PRUNE_TOOL_RESULTS_0.inner()))?;
        let keep: Option<f64> = r.opt_js(|r| r.f64())?;
        let protect: Option<f64> = r.opt_js(|r| r.f64())?;
        let out = &port::prune_tool_results(messages, keep, protect)?;
        wire::write_value(w, out, &S_PRUNE_TOOL_RESULTS_OUT)?;
        Ok(())
    })
}

static S_EXTRACT_RETENTION_0: wire::Schema = wire::Schema::List(&wire::Schema::Obj(&[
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
static S_EXTRACT_RETENTION_1: wire::Schema = wire::Schema::Dyn;
static S_EXTRACT_RETENTION_OUT: wire::Schema = wire::Schema::Obj(&[
    ("goals", wire::Schema::List(&wire::Schema::Str16)),
    ("facts", wire::Schema::List(&wire::Schema::Str16)),
    ("decisions", wire::Schema::List(&wire::Schema::Str16)),
    ("open", wire::Schema::List(&wire::Schema::Str16)),
    ("artifacts", wire::Schema::List(&wire::Schema::Str16)),
    ("steps", wire::Schema::List(&wire::Schema::Str16)),
    ("constraints", wire::Schema::List(&wire::Schema::Str16)),
]);

/// `extractRetention` over the binary wire.
#[napi(js_name = "extractRetentionWire")]
pub fn extract_retention_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let messages: Vec<serde_json::Value> =
            r.list(|r| wire::read_value(r, S_EXTRACT_RETENTION_0.inner()))?;
        let options: serde_json::Value = wire::read_value(r, &S_EXTRACT_RETENTION_1)?;
        let out = &port::extract_retention(messages, options)?;
        wire::write_value(w, out, &S_EXTRACT_RETENTION_OUT)?;
        Ok(())
    })
}

static S_MERGE_RETENTION_1: wire::Schema = wire::Schema::Dyn;
static S_MERGE_RETENTION_OUT: wire::Schema = wire::Schema::Obj(&[
    ("goals", wire::Schema::List(&wire::Schema::Str16)),
    ("facts", wire::Schema::List(&wire::Schema::Str16)),
    ("decisions", wire::Schema::List(&wire::Schema::Str16)),
    ("open", wire::Schema::List(&wire::Schema::Str16)),
    ("artifacts", wire::Schema::List(&wire::Schema::Str16)),
    ("steps", wire::Schema::List(&wire::Schema::Str16)),
    ("constraints", wire::Schema::List(&wire::Schema::Str16)),
]);

/// `mergeRetention` over the binary wire.
#[napi(js_name = "mergeRetentionWire")]
pub fn merge_retention_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let previous: Option<serde_json::Value> = wire::read_dyn_opt(r)?;
        let next: serde_json::Value = wire::read_value(r, &S_MERGE_RETENTION_1)?;
        let out = &port::merge_retention(previous, next)?;
        wire::write_value(w, out, &S_MERGE_RETENTION_OUT)?;
        Ok(())
    })
}

static S_IS_RETENTION_EMPTY_0: wire::Schema = wire::Schema::Dyn;
static S_IS_RETENTION_EMPTY_OUT: wire::Schema = wire::Schema::Dyn;

/// `isRetentionEmpty` over the binary wire.
#[napi(js_name = "isRetentionEmptyWire")]
pub fn is_retention_empty_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let retention: serde_json::Value = wire::read_value(r, &S_IS_RETENTION_EMPTY_0)?;
        let out = &port::is_retention_empty(retention)?;
        wire::write_value(w, out, &S_IS_RETENTION_EMPTY_OUT)?;
        Ok(())
    })
}

static S_RENDER_RETENTION_0: wire::Schema = wire::Schema::Dyn;

/// `renderRetention` over the binary wire.
#[napi(js_name = "renderRetentionWire")]
pub fn render_retention_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let retention: serde_json::Value = wire::read_value(r, &S_RENDER_RETENTION_0)?;
        let round: f64 = r.f64()?;
        let refs: Vec<String> = r.list(|r| r.string16())?;
        let out = &port::render_retention(retention, round, refs)?;
        w.string16(out);
        Ok(())
    })
}

static S_PROBE_ITEMS_0: wire::Schema = wire::Schema::List(&wire::Schema::Obj(&[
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
static S_PROBE_ITEMS_OUT: wire::Schema = wire::Schema::List(&wire::Schema::Obj(&[
    ("label", wire::Schema::Str16),
    ("key", wire::Schema::Str16),
]));

/// `probeItems` over the binary wire.
#[napi(js_name = "probeItemsWire")]
pub fn probe_items_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let dropped: Vec<serde_json::Value> =
            r.list(|r| wire::read_value(r, S_PROBE_ITEMS_0.inner()))?;
        let out = &port::probe_items(dropped)?;
        w.tag(1);
        w.count(out.len());
        for x0 in out.iter() {
            wire::write_value(w, x0, S_PROBE_ITEMS_OUT.inner())?;
        }
        Ok(())
    })
}

static S_PROBE_CHECK_0: wire::Schema = wire::Schema::List(&wire::Schema::Obj(&[
    ("label", wire::Schema::Str16),
    ("key", wire::Schema::Str16),
]));
static S_PROBE_CHECK_OUT: wire::Schema = wire::Schema::Obj(&[
    ("total", wire::Schema::Num),
    ("kept", wire::Schema::Num),
    ("rate", wire::Schema::Num),
    ("missing", wire::Schema::List(&wire::Schema::Str16)),
    ("passed", wire::Schema::Bool),
]);

/// `probeCheck` over the binary wire.
#[napi(js_name = "probeCheckWire")]
pub fn probe_check_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let items: Vec<serde_json::Value> =
            r.list(|r| wire::read_value(r, S_PROBE_CHECK_0.inner()))?;
        let text: String = r.string16()?;
        let floor: f64 = r.f64()?;
        let out = &port::probe_check(items, text, floor)?;
        wire::write_value(w, out, &S_PROBE_CHECK_OUT)?;
        Ok(())
    })
}

static S_ENSURE_SAFETY_OUT: wire::Schema = wire::Schema::Obj(&[
    ("injection", wire::Schema::List(&wire::Schema::Str16)),
    ("restored", wire::Schema::Bool),
]);

/// `ensureSafety` over the binary wire.
#[napi(js_name = "ensureSafetyWire")]
pub fn ensure_safety_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let injection: Vec<String> = r.list(|r| r.string16())?;
        let safety: String = r.string16()?;
        let out = &port::ensure_safety(injection, safety)?;
        wire::write_value(w, out, &S_ENSURE_SAFETY_OUT)?;
        Ok(())
    })
}

static S_GOVERN_0: wire::Schema = wire::Schema::Dyn;
static S_GOVERN_OUT: wire::Schema = wire::Schema::Obj(&[
    (
        "messages",
        wire::Schema::List(&wire::Schema::Obj(&[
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
        ])),
    ),
    ("injection", wire::Schema::List(&wire::Schema::Str16)),
    (
        "report",
        wire::Schema::Obj(&[
            ("window", wire::Schema::Num),
            ("ceiling", wire::Schema::Num),
            ("tokens", wire::Schema::Num),
            ("estimatedTokens", wire::Schema::Num),
            ("tools", wire::Schema::Num),
            ("ratio", wire::Schema::Num),
            ("overflow", wire::Schema::Num),
            (
                "blocks",
                wire::Schema::List(&wire::Schema::Obj(&[
                    ("name", wire::Schema::Str16),
                    ("label", wire::Schema::Str16),
                    ("quota", wire::Schema::Num),
                    ("allowance", wire::Schema::Num),
                    ("tokens", wire::Schema::Num),
                    (
                        "items",
                        wire::Schema::List(&wire::Schema::Obj(&[
                            ("label", wire::Schema::Str16),
                            ("tokens", wire::Schema::Num),
                            ("ref", wire::Schema::Str16),
                        ])),
                    ),
                ])),
            ),
            ("actions", wire::Schema::List(&wire::Schema::Str16)),
            ("cache", wire::Schema::Str16),
            ("estimated", wire::Schema::Bool),
        ]),
    ),
    ("actions", wire::Schema::List(&wire::Schema::Str16)),
    (
        "pruned",
        wire::Schema::Obj(&[("count", wire::Schema::Num), ("freed", wire::Schema::Num)]),
    ),
    (
        "compaction",
        wire::Schema::OptJs(&wire::Schema::Obj(&[
            ("round", wire::Schema::Num),
            ("trigger", wire::Schema::Str16),
            (
                "retention",
                wire::Schema::Obj(&[
                    ("goals", wire::Schema::List(&wire::Schema::Str16)),
                    ("facts", wire::Schema::List(&wire::Schema::Str16)),
                    ("decisions", wire::Schema::List(&wire::Schema::Str16)),
                    ("open", wire::Schema::List(&wire::Schema::Str16)),
                    ("artifacts", wire::Schema::List(&wire::Schema::Str16)),
                    ("steps", wire::Schema::List(&wire::Schema::Str16)),
                    ("constraints", wire::Schema::List(&wire::Schema::Str16)),
                ]),
            ),
            ("text", wire::Schema::Str16),
            (
                "probe",
                wire::Schema::Obj(&[
                    ("total", wire::Schema::Num),
                    ("kept", wire::Schema::Num),
                    ("rate", wire::Schema::Num),
                    ("missing", wire::Schema::List(&wire::Schema::Str16)),
                    ("passed", wire::Schema::Bool),
                ]),
            ),
            ("before", wire::Schema::Num),
            ("after", wire::Schema::Num),
            ("freed", wire::Schema::Num),
            ("dropped", wire::Schema::Num),
            ("refs", wire::Schema::List(&wire::Schema::Str16)),
            ("blockedReason", wire::Schema::Str16),
        ])),
    ),
    ("rejected", wire::Schema::Str16),
]);

/// `govern` over the binary wire.
#[napi(js_name = "governWire")]
pub fn govern_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let input: serde_json::Value = wire::read_value(r, &S_GOVERN_0)?;
        let out = &port::govern(input)?;
        wire::write_value(w, out, &S_GOVERN_OUT)?;
        Ok(())
    })
}

static S_COMPOSE_PREFIX_0: wire::Schema = wire::Schema::Dyn;

/// `composePrefix` over the binary wire.
#[napi(js_name = "composePrefixWire")]
pub fn compose_prefix_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let input: serde_json::Value = wire::read_value(r, &S_COMPOSE_PREFIX_0)?;
        let out = &port::compose_prefix(input)?;
        w.string16(out);
        Ok(())
    })
}

static S_COMPOSE_SAFETY_0: wire::Schema = wire::Schema::Dyn;

/// `composeSafety` over the binary wire.
#[napi(js_name = "composeSafetyWire")]
pub fn compose_safety_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let input: serde_json::Value = wire::read_value(r, &S_COMPOSE_SAFETY_0)?;
        let out = &port::compose_safety(input)?;
        w.string16(out);
        Ok(())
    })
}

static S_COMPOSE_INJECTION_0: wire::Schema = wire::Schema::Dyn;

/// `composeInjection` over the binary wire.
#[napi(js_name = "composeInjectionWire")]
pub fn compose_injection_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let input: serde_json::Value = wire::read_value(r, &S_COMPOSE_INJECTION_0)?;
        let compacted: Option<String> = r.opt_js(|r| r.string16())?;
        let out = &port::compose_injection(input, compacted)?;
        w.tag(1);
        w.count(out.len());
        for x0 in out.iter() {
            w.string16(x0);
        }
        Ok(())
    })
}

/// `joinInjection` over the binary wire.
#[napi(js_name = "joinInjectionWire")]
pub fn join_injection_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let paragraphs: Vec<String> = r.list(|r| r.string16())?;
        let out = &port::join_injection(paragraphs)?;
        w.string16(out);
        Ok(())
    })
}

/// `droppableRank` over the binary wire.
#[napi(js_name = "droppableRankWire")]
pub fn droppable_rank_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let paragraph: String = r.string16()?;
        let out = &port::droppable_rank(paragraph)?;
        match out {
            Some(x0) => {
                w.tag(1);
                w.f64(*x0);
            }
            None => w.tag(2),
        }
        Ok(())
    })
}

static S_SHRINK_INJECTION_OUT: wire::Schema = wire::Schema::Obj(&[
    ("paragraphs", wire::Schema::List(&wire::Schema::Str16)),
    ("dropped", wire::Schema::List(&wire::Schema::Str16)),
]);

/// `shrinkInjection` over the binary wire.
#[napi(js_name = "shrinkInjectionWire")]
pub fn shrink_injection_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let paragraphs: Vec<String> = r.list(|r| r.string16())?;
        let out = &port::shrink_injection(paragraphs)?;
        wire::write_value(w, out, &S_SHRINK_INJECTION_OUT)?;
        Ok(())
    })
}

static S_CACHE_HINT_OUT: wire::Schema = wire::Schema::Dyn;

/// `cacheHint` over the binary wire.
#[napi(js_name = "cacheHintWire")]
pub fn cache_hint_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let mode: String = r.string16()?;
        let out = &port::cache_hint(mode)?;
        wire::write_value(w, out, &S_CACHE_HINT_OUT)?;
        Ok(())
    })
}

static S_NORMALIZE_POLICY_0: wire::Schema = wire::Schema::Dyn;
static S_NORMALIZE_POLICY_OUT: wire::Schema = wire::Schema::Obj(&[
    ("quotas", wire::Schema::Map16(&wire::Schema::Num)),
    ("compactionThreshold", wire::Schema::Num),
    ("aggressiveThreshold", wire::Schema::Num),
    ("preserveTailTurns", wire::Schema::Num),
    ("probeFloor", wire::Schema::Num),
    ("maxCompactionRounds", wire::Schema::Num),
    ("cacheMode", wire::Schema::Str16),
    (
        "goals",
        wire::Schema::Obj(&[
            ("pruneToolResults", wire::Schema::Bool),
            ("compaction", wire::Schema::Bool),
            ("structuredNotes", wire::Schema::Bool),
            ("subagentIsolation", wire::Schema::Bool),
            ("onDemandRetrieval", wire::Schema::Bool),
        ]),
    ),
]);

/// `normalizePolicy` over the binary wire.
#[napi(js_name = "normalizePolicyWire")]
pub fn normalize_policy_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let value: serde_json::Value = wire::read_value(r, &S_NORMALIZE_POLICY_0)?;
        let out = &port::normalize_policy(value)?;
        wire::write_value(w, out, &S_NORMALIZE_POLICY_OUT)?;
        Ok(())
    })
}
