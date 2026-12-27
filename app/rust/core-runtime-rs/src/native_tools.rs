use std::sync::LazyLock;

use async_trait::async_trait;
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use chrono::{Datelike, Local, NaiveDate, SecondsFormat, TimeZone, Utc, Weekday};
use chrono_tz::Tz;
use md5::{Digest as _, Md5};
use percent_encoding::{AsciiSet, CONTROLS, percent_decode_str, utf8_percent_encode};
use regex::Regex;
use serde_json::{Map, Value, json};
use sha1::Sha1;
use sha2::Sha256;
use uuid::Uuid;

use crate::tool::{ToolExecution, ToolExecutor};

static HAN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\p{Script=Han}").expect("han"));
static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[A-Za-z0-9_'’-]+").expect("word"));
static SENTENCE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[。！？!?…]+|\.\s").expect("sentence"));
static PARAGRAPH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\n\s*\n").expect("paragraph"));
static LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\r\n|\r|\n").expect("line"));
const URL_ENCODE: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'<')
    .add(b'>')
    .add(b'`')
    .add(b'#')
    .add(b'?')
    .add(b'{')
    .add(b'}')
    .add(b'/')
    .add(b':')
    .add(b';')
    .add(b'=')
    .add(b'&')
    .add(b'+')
    .add(b'$')
    .add(b',')
    .add(b'@');

pub struct PureToolExecutor;

/// Built-in tools that do not own persisted state: pure computation first, then workspace/network I/O.
pub struct LocalToolExecutor {
    workspace: crate::WorkspaceToolExecutor,
}

impl LocalToolExecutor {
    pub fn new(workspace: crate::WorkspaceToolExecutor) -> Self {
        Self { workspace }
    }
}

#[async_trait]
impl ToolExecutor for LocalToolExecutor {
    async fn execute(
        &self,
        run: &Value,
        tool: &Value,
        args: &Map<String, Value>,
    ) -> ToolExecution {
        let result = PureToolExecutor.execute(run, tool, args).await;
        if result
            .output
            .get("error")
            .and_then(Value::as_str)
            .is_some_and(|error| error.starts_with("工具「") && error.ends_with("」尚未接入 Rust 本地执行器"))
        {
            return self.workspace.execute(run, tool, args).await;
        }
        result
    }
}

#[async_trait]
impl ToolExecutor for PureToolExecutor {
    async fn execute(
        &self,
        _run: &Value,
        tool: &Value,
        args: &Map<String, Value>,
    ) -> ToolExecution {
        let name = tool.get("name").and_then(Value::as_str).unwrap_or("");
        let output = match name {
            "builtin_json" => json_tool(
                args.get("text").and_then(Value::as_str).unwrap_or(""),
                args.get("mode").and_then(Value::as_str).unwrap_or("pretty"),
            ),
            "builtin_text_stats" => Ok(text_stats(
                args.get("text").and_then(Value::as_str).unwrap_or(""),
            )),
            "builtin_text_convert" => text_convert(
                args.get("text").and_then(Value::as_str).unwrap_or(""),
                args.get("operation").and_then(Value::as_str).unwrap_or(""),
            ),
            "builtin_hash" => hash_encode(
                args.get("text").and_then(Value::as_str).unwrap_or(""),
                args.get("operation").and_then(Value::as_str).unwrap_or(""),
            ),
            "builtin_jwt" => jwt_tool(args.get("token").and_then(Value::as_str).unwrap_or("")),
            "builtin_random" => random_tool(
                args.get("kind").and_then(Value::as_str).unwrap_or(""),
                args.get("length"),
                args.get("count"),
            ),
            "builtin_password" => password_tool(
                args.get("length"),
                args.get("count"),
                args.get("charset").and_then(Value::as_str),
            ),
            "builtin_timestamp" => timestamp_tool(
                args.get("value").and_then(Value::as_str).unwrap_or(""),
                args.get("timezone").and_then(Value::as_str).unwrap_or(""),
            ),
            "builtin_api_docs" => Ok(crate::api_docs::search(
                args.get("query").and_then(Value::as_str).unwrap_or(""),
                8,
            )),
            _ => Err(format!("工具「{name}」尚未接入 Rust 本地执行器")),
        };
        ToolExecution {
            output: match output {
                Ok(value) => value,
                Err(error) => json!({"error": error}),
            },
            duration_ms: 0,
        }
    }
}

fn json_tool(input: &str, mode: &str) -> std::result::Result<Value, String> {
    let value: Value =
        serde_json::from_str(input).map_err(|error| format!("JSON 解析失败：{error}"))?;
    let result = if mode == "minify" {
        value.to_string()
    } else {
        serde_json::to_string_pretty(&value).map_err(|error| error.to_string())?
    };
    let shape = if let Some(array) = value.as_array() {
        format!("数组 · {} 项", array.len())
    } else if let Some(object) = value.as_object() {
        format!("对象 · {} 个键", object.len())
    } else if value.is_null() {
        "null".into()
    } else {
        "单值".into()
    };
    Ok(json!({
        "mode": mode,
        "result": result,
        "characters": result.encode_utf16().count(),
        "shape": shape
    }))
}

fn text_stats(input: &str) -> Value {
    let lines = if input.is_empty() {
        Vec::new()
    } else {
        LINE.split(input).collect::<Vec<_>>()
    };
    let han = HAN.find_iter(input).count();
    let words = WORD.find_iter(input).count();
    let paragraphs = PARAGRAPH
        .split(input)
        .filter(|part| !part.trim().is_empty())
        .count();
    let sentences = SENTENCE
        .split(input)
        .filter(|part| !part.trim().is_empty())
        .count();
    let longest_line = lines
        .iter()
        .map(|line| line.chars().count())
        .max()
        .unwrap_or(0);
    let reading_minutes = ((han as f64 / 300.0 + words as f64 / 200.0) * 10.0).round() / 10.0;
    json!({
        "characters": input.chars().count(),
        "charactersNoSpace": input.chars().filter(|character| !character.is_whitespace()).count(),
        "han": han,
        "words": words,
        "lines": lines.len(),
        "paragraphs": paragraphs,
        "sentences": sentences,
        "longestLine": longest_line,
        "bytes": input.len(),
        "readingMinutes": if reading_minutes.fract() == 0.0 { json!(reading_minutes as i64) } else { json!(reading_minutes) }
    })
}

const TOKEN_ALPHABET: &str = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

fn random_tool(
    kind: &str,
    length: Option<&Value>,
    count: Option<&Value>,
) -> std::result::Result<Value, String> {
    let total = optional_integer(count, "生成个数", 1, 20)?.unwrap_or(1);
    if kind == "uuid" {
        let items = (0..total)
            .map(|_| Value::String(Uuid::new_v4().to_string()))
            .collect::<Vec<_>>();
        return Ok(json!({
            "kind": kind,
            "count": total,
            "items": items,
            "entropy": 122,
            "strength": "很强",
            "note": "UUID v4 的随机位为 122 位；长度固定 36、字符集是十六进制，因此不返回 length 与 alphabet"
        }));
    }
    if kind != "token" {
        return Err(format!("不支持的生成类型：{kind}"));
    }
    let size = optional_integer(length, "长度", 8, 128)?.unwrap_or(32);
    let mut items = Vec::new();
    for _ in 0..total {
        items.push(Value::String(pick(TOKEN_ALPHABET, size)?));
    }
    let entropy = (size as f64 * (TOKEN_ALPHABET.len() as f64).log2()).round() as i64;
    Ok(json!({
        "kind": kind,
        "count": total,
        "items": items,
        "length": size,
        "alphabet": TOKEN_ALPHABET.len(),
        "entropy": entropy,
        "strength": strength_of(entropy)
    }))
}

fn password_tool(
    length: Option<&Value>,
    count: Option<&Value>,
    charset: Option<&str>,
) -> std::result::Result<Value, String> {
    let total = optional_integer(count, "生成个数", 1, 20)?.unwrap_or(1);
    let size = optional_integer(length, "长度", 8, 128)?.unwrap_or(20);
    let name = charset.filter(|value| !value.is_empty()).unwrap_or("默认");
    let (label, classes): (&str, Vec<&str>) = match name {
        "默认" => (
            "小写 + 大写 + 数字 + 符号",
            vec![
                "abcdefghijkmnopqrstuvwxyz",
                "ABCDEFGHJKLMNPQRSTUVWXYZ",
                "23456789",
                "!@#$%^&*-_=+",
            ],
        ),
        "纯字母数字" => (
            "小写 + 大写 + 数字（不含符号）",
            vec![
                "abcdefghijkmnopqrstuvwxyz",
                "ABCDEFGHJKLMNPQRSTUVWXYZ",
                "23456789",
            ],
        ),
        "扩展符号" => (
            "小写 + 大写 + 数字 + 扩展符号",
            vec![
                "abcdefghijkmnopqrstuvwxyz",
                "ABCDEFGHJKLMNPQRSTUVWXYZ",
                "23456789",
                "!@#$%^&*-_=+()[]{}<>?,.;:/|~",
            ],
        ),
        _ => return Err(format!("不支持的字符集：{name}")),
    };
    let alphabet = classes.join("");
    let mut items = Vec::new();
    for _ in 0..total {
        let mut characters = Vec::new();
        if size < classes.len() {
            characters.extend(pick(&alphabet, size)?.chars());
        } else {
            for class in &classes {
                characters.push(
                    class
                        .chars()
                        .nth(random_index(class.chars().count())?)
                        .unwrap(),
                );
            }
            while characters.len() < size {
                characters.push(
                    alphabet
                        .chars()
                        .nth(random_index(alphabet.chars().count())?)
                        .unwrap(),
                );
            }
            for index in (1..characters.len()).rev() {
                let swap = random_index(index + 1)?;
                characters.swap(index, swap);
            }
        }
        items.push(Value::String(characters.into_iter().collect()));
    }
    let entropy = (size as f64 * (alphabet.chars().count() as f64).log2()).round() as i64;
    Ok(json!({
        "count": total,
        "items": items,
        "length": size,
        "charset": name,
        "alphabet": alphabet.chars().count(),
        "classes": label,
        "entropy": entropy,
        "strength": strength_of(entropy),
        "crackTime": crack_time(entropy),
        "caveat": "熵按字符集大小与长度估算，是上限：强制每类至少出现一个会略微降低实际熵，口令越短折扣越大。口令本身够强，但重复使用、被钓鱼或被记录仍会泄露——建议配合密码管理器，不要在多处复用。"
    }))
}

fn pick(alphabet: &str, length: usize) -> std::result::Result<String, String> {
    let characters = alphabet.chars().collect::<Vec<_>>();
    let mut output = String::new();
    for _ in 0..length {
        output.push(characters[random_index(characters.len())?]);
    }
    Ok(output)
}

fn random_index(max: usize) -> std::result::Result<usize, String> {
    let limit = 256 - (256 % max);
    loop {
        let mut byte = [0u8; 1];
        getrandom::fill(&mut byte).map_err(|error| error.to_string())?;
        if (byte[0] as usize) < limit {
            return Ok(byte[0] as usize % max);
        }
    }
}

fn optional_integer(
    value: Option<&Value>,
    name: &str,
    min: i64,
    max: i64,
) -> std::result::Result<Option<usize>, String> {
    let Some(value) = value.filter(|value| !value.is_null()) else {
        return Ok(None);
    };
    let number = value
        .as_f64()
        .filter(|number| number.is_finite() && number.fract() == 0.0)
        .map(|number| number as i64)
        .filter(|number| (*number >= min) && (*number <= max));
    number
        .map(|number| number as usize)
        .map(Some)
        .ok_or_else(|| format!("{name}须为 {min}–{max} 之间的整数"))
}

fn strength_of(entropy: i64) -> &'static str {
    if entropy >= 100 {
        "很强"
    } else if entropy >= 75 {
        "强"
    } else if entropy >= 50 {
        "中等"
    } else {
        "偏弱"
    }
}

fn crack_time(entropy: i64) -> String {
    let seconds = 2_f64.powi(entropy as i32 - 1) / 1e12;
    if seconds < 1.0 {
        "不到 1 秒".into()
    } else if seconds < 60.0 {
        format!("约 {} 秒", seconds.round())
    } else if seconds < 3600.0 {
        format!("约 {} 分钟", (seconds / 60.0).round())
    } else if seconds < 86400.0 {
        format!("约 {} 小时", (seconds / 3600.0).round())
    } else {
        let years = seconds / 31_557_600.0;
        if years < 1.0 {
            format!("约 {} 天", (seconds / 86400.0).round())
        } else if years < 1000.0 {
            format!("约 {years:.0} 年")
        } else if years < 1e6 {
            format!("约 {:.0} 千年", years / 1000.0)
        } else if years < 1e9 {
            format!("约 {:.0} 百万年", years / 1e6)
        } else if years < 1.38e10 {
            format!("约 {:.0} 十亿年", years / 1e9)
        } else {
            "远超宇宙年龄（> 138 亿年）".into()
        }
    }
}

fn text_convert(input: &str, operation: &str) -> std::result::Result<Value, String> {
    let lines = LINE.split(input).collect::<Vec<_>>();
    let result = match operation {
        "trim" => lines
            .iter()
            .map(|line| line.trim())
            .collect::<Vec<_>>()
            .join("\n")
            .trim()
            .to_string(),
        "collapse" => {
            let horizontal = Regex::new(r"[ \t]+").expect("horizontal");
            let paragraphs = Regex::new(r"\n{3,}").expect("paragraphs");
            paragraphs
                .replace_all(&horizontal.replace_all(&lines.join("\n"), " "), "\n\n")
                .trim()
                .to_string()
        }
        "upper" => input.to_uppercase(),
        "lower" => input.to_lowercase(),
        "fullwidth" => input
            .chars()
            .map(|character| {
                if ('!' as u32..='~' as u32).contains(&(character as u32)) {
                    char::from_u32(character as u32 + 0xfee0).unwrap_or(character)
                } else {
                    character
                }
            })
            .collect(),
        "halfwidth" => input
            .chars()
            .map(|character| {
                if ('\u{ff01}'..='\u{ff5e}').contains(&character) {
                    char::from_u32(character as u32 - 0xfee0).unwrap_or(character)
                } else if character == '\u{3000}' {
                    ' '
                } else {
                    character
                }
            })
            .collect(),
        "removeEmptyLines" => lines
            .iter()
            .filter(|line| !line.trim().is_empty())
            .copied()
            .collect::<Vec<_>>()
            .join("\n"),
        "dedupe" => {
            let mut seen = std::collections::HashSet::new();
            lines
                .into_iter()
                .filter(|line| seen.insert((*line).to_string()))
                .collect::<Vec<_>>()
                .join("\n")
        }
        "sort" => {
            // ponytail: scalar order until the Rust runtime carries ICU zh collation.
            let mut values = lines.clone();
            values.sort();
            values.join("\n")
        }
        "sortDedupe" => {
            let mut values = lines.clone();
            values.sort();
            values.dedup();
            values.join("\n")
        }
        "reverseLines" => lines.iter().rev().copied().collect::<Vec<_>>().join("\n"),
        _ => return Err(format!("不支持的转换方式：{operation}")),
    };
    Ok(json!({
        "operation": operation,
        "result": result,
        "characters": result.chars().count()
    }))
}

fn hash_encode(input: &str, operation: &str) -> std::result::Result<Value, String> {
    let result = match operation {
        "sha256" => hex(&Sha256::digest(input.as_bytes())),
        "sha1" => hex(&Sha1::digest(input.as_bytes())),
        "md5" => hex(&Md5::digest(input.as_bytes())),
        "base64" => STANDARD.encode(input.as_bytes()),
        "base64url" => URL_SAFE_NO_PAD.encode(input.as_bytes()),
        "base64Decode" => {
            let clean = input
                .chars()
                .filter(|character| !character.is_whitespace())
                .collect::<String>();
            let url_safe = clean.contains('-') || clean.contains('_');
            let standard = clean.contains('+') || clean.contains('/');
            if url_safe && standard {
                return Err("Base64 与 Base64URL 字符不能混用".into());
            }
            let decoded = if url_safe {
                URL_SAFE_NO_PAD
                    .decode(clean.trim_end_matches('='))
                    .map_err(|_| "不是有效的 Base64 文本".to_string())?
            } else {
                STANDARD
                    .decode(clean.as_bytes())
                    .map_err(|_| "不是有效的 Base64 文本".to_string())?
            };
            String::from_utf8_lossy(&decoded).into_owned()
        }
        "url" => utf8_percent_encode(input, URL_ENCODE).to_string(),
        "urlDecode" => percent_decode_str(input)
            .decode_utf8()
            .map_err(|_| "不是有效的 URL 编码文本".to_string())?
            .into_owned(),
        _ => return Err(format!("不支持的编码方式：{operation}")),
    };
    let note = if matches!(operation, "md5" | "sha1") {
        "md5 与 sha1 已有碰撞实例，仅可用于校验与缓存键，不可用于口令存储或签名"
    } else {
        ""
    };
    Ok(json!({"operation": operation, "result": result, "note": note}))
}

fn timestamp_tool(value: &str, timezone: &str) -> std::result::Result<Value, String> {
    let raw = value.trim();
    let now = Utc::now();
    let date = if raw.eq_ignore_ascii_case("now") {
        now
    } else if Regex::new(r"^-?\d+(?:\.\d+)?$")
        .expect("number")
        .is_match(raw)
    {
        let digits = raw
            .chars()
            .filter(|character| !matches!(character, '-' | '.'))
            .count();
        let number = raw.parse::<f64>().map_err(|error| error.to_string())?;
        let milliseconds = if digits <= 10 {
            number * 1000.0
        } else {
            number
        };
        Utc.timestamp_millis_opt(milliseconds as i64)
            .single()
            .ok_or_else(|| {
                "无法识别的时间戳或日期，例如 1700000000、1700000000000、2026-09-13 或 now"
                    .to_string()
            })?
    } else if let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(raw) {
        parsed.with_timezone(&Utc)
    } else if let Ok(date) = NaiveDate::parse_from_str(raw, "%Y-%m-%d") {
        Utc.from_utc_datetime(&date.and_hms_opt(0, 0, 0).unwrap())
    } else {
        return Err(
            "无法识别的时间戳或日期，例如 1700000000、1700000000000、2026-09-13 或 now".into(),
        );
    };
    let zone_name = if timezone.trim().is_empty() {
        iana_time_zone::get_timezone().unwrap_or_else(|_| "UTC".into())
    } else {
        timezone
            .parse::<Tz>()
            .map_err(|_| format!("时区标识无效：{timezone}，例如 Asia/Shanghai、UTC"))?
            .name()
            .to_string()
    };
    let zone = zone_name
        .parse::<Tz>()
        .map_err(|_| format!("时区标识无效：{zone_name}，例如 Asia/Shanghai、UTC"))?;
    let zoned = date.with_timezone(&zone);
    let local = date.with_timezone(&Local);
    let delta = date.timestamp_millis() - Utc::now().timestamp_millis();
    Ok(json!({
        "seconds": date.timestamp(),
        "milliseconds": date.timestamp_millis(),
        "iso": date.to_rfc3339_opts(SecondsFormat::Millis, true),
        "utc": date.format("%a, %d %b %Y %H:%M:%S GMT").to_string(),
        "local": local.format("%Y/%m/%d %H:%M:%S").to_string(),
        "zone": zone_name,
        "zoned": zoned.format("%Y/%m/%d %H:%M:%S").to_string(),
        "weekday": weekday_cn(zoned.weekday()),
        "relative": relative_cn(delta)
    }))
}

fn weekday_cn(weekday: Weekday) -> &'static str {
    match weekday {
        Weekday::Mon => "星期一",
        Weekday::Tue => "星期二",
        Weekday::Wed => "星期三",
        Weekday::Thu => "星期四",
        Weekday::Fri => "星期五",
        Weekday::Sat => "星期六",
        Weekday::Sun => "星期日",
    }
}

fn relative_cn(delta_ms: i64) -> String {
    let units = [
        ("年", 31_536_000_000_i64),
        ("个月", 2_592_000_000),
        ("天", 86_400_000),
        ("小时", 3_600_000),
        ("分钟", 60_000),
        ("秒", 1_000),
    ];
    for (label, size) in units {
        if delta_ms.abs() >= size {
            let value = (delta_ms as f64 / size as f64).round() as i64;
            return if value < 0 {
                format!("{}{label}前", value.abs())
            } else if value > 0 {
                format!("{}{label}后", value)
            } else {
                "就在此刻".into()
            };
        }
    }
    "就在此刻".into()
}

fn jwt_tool(token: &str) -> std::result::Result<Value, String> {
    let parts = token.trim().split('.').collect::<Vec<_>>();
    if parts.len() != 3 {
        return Err("JWT 应由三段用点分隔的内容组成".into());
    }
    let decode = |segment: &str, name: &str| -> std::result::Result<Map<String, Value>, String> {
        if segment.is_empty()
            || !segment.chars().all(|character| {
                character.is_ascii_alphanumeric() || matches!(character, '-' | '_')
            })
        {
            return Err(format!("{name}不是有效的 Base64URL 片段"));
        }
        let bytes = URL_SAFE_NO_PAD
            .decode(segment)
            .map_err(|_| format!("{name}不是有效的 Base64URL 片段"))?;
        let value: Value =
            serde_json::from_slice(&bytes).map_err(|_| format!("{name}不是合法 JSON"))?;
        value
            .as_object()
            .cloned()
            .ok_or_else(|| format!("{name}不是 JSON 对象"))
    };
    let header = decode(parts[0], "头部")?;
    let payload = decode(parts[1], "载荷")?;
    let at = |value: Option<&Value>| {
        value
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite())
            .and_then(|value| {
                Utc.timestamp_millis_opt((value * 1000.0) as i64)
                    .single()
                    .map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true))
            })
    };
    let expired = payload
        .get("exp")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .map(|value| value * 1000.0 <= Utc::now().timestamp_millis() as f64);
    Ok(json!({
        "header": header,
        "payload": payload,
        "algorithm": header.get("alg").and_then(Value::as_str).unwrap_or("未声明"),
        "issuedAt": at(payload.get("iat")),
        "notBefore": at(payload.get("nbf")),
        "expiresAt": at(payload.get("exp")),
        "expired": expired,
        "caveat": "只解码、未验证签名，也未校验签发方与受众——解码成功不代表这个令牌有效。alg 为 none 的令牌尤其不能当凭证使用。"
    }))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_json_and_counts_text_by_code_points() {
        assert_eq!(
            json_tool(r#"{"b":2,"a":1}"#, "pretty").unwrap()["result"],
            json!("{\n  \"b\": 2,\n  \"a\": 1\n}")
        );
        let stats = text_stats("你好 world\n\n第二段😀");
        assert_eq!(stats["characters"], json!(14));
        assert_eq!(stats["han"], json!(5));
        assert_eq!(stats["words"], json!(1));
        assert_eq!(stats["paragraphs"], json!(2));
        assert_eq!(stats["longestLine"], json!(8));
    }

    #[test]
    fn converts_text_and_encodes_hashes() {
        assert_eq!(
            text_convert(" héllo ", "trim").unwrap()["result"],
            json!("héllo")
        );
        assert_eq!(
            text_convert("ABC", "fullwidth").unwrap()["result"],
            json!("ＡＢＣ")
        );
        assert_eq!(
            text_convert("ＡＢＣ", "halfwidth").unwrap()["result"],
            json!("ABC")
        );
        assert_eq!(
            hash_encode("abc", "sha256").unwrap()["result"],
            json!("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        );
        assert_eq!(
            hash_encode("你好", "base64url").unwrap()["result"],
            json!("5L2g5aW9")
        );
    }

    #[test]
    fn decodes_jwt_without_claiming_signature_validity() {
        let token = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyIiwiaWF0IjoxNzAwMDAwMDAwfQ.";
        let decoded = jwt_tool(token).unwrap();
        assert_eq!(decoded["algorithm"], json!("none"));
        assert_eq!(decoded["payload"]["sub"], json!("user"));
        assert_eq!(decoded["issuedAt"], json!("2023-11-14T22:13:20.000Z"));
        assert!(decoded["caveat"].as_str().unwrap().contains("未验证签名"));
    }

    #[test]
    fn generates_unambiguous_tokens_uuids_and_class_complete_passwords() {
        let token = random_tool("token", Some(&json!(16)), Some(&json!(2))).unwrap();
        assert_eq!(token["items"].as_array().unwrap().len(), 2);
        assert_eq!(token["alphabet"], json!(57));
        assert!(
            token["items"].as_array().unwrap().iter().all(|item| item
                .as_str()
                .unwrap()
                .chars()
                .count()
                == 16)
        );
        let uuid = random_tool("uuid", None, Some(&json!(2))).unwrap();
        assert_eq!(uuid["items"].as_array().unwrap().len(), 2);
        assert!(uuid["items"][0].as_str().unwrap().len() == 36);

        let password = password_tool(Some(&json!(20)), Some(&json!(1)), Some("默认")).unwrap();
        let value = password["items"][0].as_str().unwrap();
        assert_eq!(value.chars().count(), 20);
        assert!(
            value
                .chars()
                .any(|character| character.is_ascii_lowercase())
        );
        assert!(
            value
                .chars()
                .any(|character| character.is_ascii_uppercase())
        );
        assert!(value.chars().any(|character| character.is_ascii_digit()));
        assert!(
            value
                .chars()
                .any(|character| "!@#$%^&*-_=+".contains(character))
        );
    }

    #[test]
    fn converts_timestamp_with_iana_zone_and_weekday() {
        let value = timestamp_tool("1700000000", "Asia/Shanghai").unwrap();
        assert_eq!(value["seconds"], json!(1_700_000_000));
        assert_eq!(value["milliseconds"], json!(1_700_000_000_000_i64));
        assert_eq!(value["iso"], json!("2023-11-14T22:13:20.000Z"));
        assert_eq!(value["utc"], json!("Tue, 14 Nov 2023 22:13:20 GMT"));
        assert_eq!(value["zone"], json!("Asia/Shanghai"));
        assert_eq!(value["zoned"], json!("2023/11/15 06:13:20"));
        assert_eq!(value["weekday"], json!("星期三"));
    }
}
