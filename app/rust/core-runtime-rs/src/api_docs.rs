use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Value, json};

static DOCS: LazyLock<Vec<Value>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../data/api-docs.json")).expect("embedded API docs")
});
static TOKEN_SPLIT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\s,，、/]+").expect("api doc tokens"));

pub fn search(requested_query: &str, requested_limit: usize) -> Value {
    let display_query = requested_query.trim();
    let query = display_query.to_lowercase();
    let limit = requested_limit.clamp(1, 10);
    if query.is_empty() {
        return output(
            display_query,
            DOCS.iter().take(limit).cloned().collect::<Vec<_>>(),
        );
    }
    let tokens = TOKEN_SPLIT
        .split(&query)
        .filter(|token| !token.is_empty())
        .collect::<Vec<_>>();
    let mut matches = DOCS
        .iter()
        .filter_map(|item| {
            let name = item.get("name").and_then(Value::as_str).unwrap_or("");
            let id = item.get("id").and_then(Value::as_str).unwrap_or("");
            let aliases = item
                .get("aliases")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .unwrap_or_default();
            let haystack = format!("{name} {aliases} {id}").to_lowercase();
            let mut score = 0;
            if haystack.contains(&query) {
                score += 10;
            }
            for token in &tokens {
                if haystack.contains(*token) {
                    score += 3;
                }
            }
            if name.to_lowercase().starts_with(&query) {
                score += 5;
            }
            (score > 0).then_some((score, name.to_lowercase(), item))
        })
        .collect::<Vec<_>>();
    matches.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(&right.1)));
    output(
        display_query,
        matches
            .into_iter()
            .take(limit)
            .map(|(_, _, item)| item.clone())
            .collect(),
    )
}

fn output(query: &str, results: Vec<Value>) -> Value {
    json!({
        "query": query,
        "count": results.len(),
        "results": results,
        "note": if results.is_empty() {
            "内置目录里没有匹配项。换供应商英文名或模型名再试；不要编造官方链接。"
        } else {
            "这些是内置的官方链接目录，不经过模型记忆。需要文档正文时用 builtin_web_fetch 打开对应页面；引用时给完整链接。"
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_official_provider_links_offline() {
        let deepseek = search("deepseek", 8);
        assert_eq!(deepseek["count"], json!(1));
        assert_eq!(deepseek["results"][0]["id"], json!("deepseek"));
        assert_eq!(
            deepseek["results"][0]["keys"],
            json!("https://platform.deepseek.com/api_keys")
        );
        let gemini = search("gemini models", 8);
        assert_eq!(gemini["results"][0]["id"], json!("gemini"));
        assert_eq!(search("不存在的厂商", 8)["count"], json!(0));
    }
}
