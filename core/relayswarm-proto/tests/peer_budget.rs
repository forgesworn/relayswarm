//! Replays `core/vectors/peer-budget.json`, written from the JavaScript budget
//! by `npm run proto:budget`: every case must give the JavaScript's output.

use relayswarm_proto::budget::{
    buffered_peer_budget, duration_ms_of, origin_recovery_reserve_ms, percentile, sustainable_wait, unattached_peer_budget,
    BufferedGeometry,
};
use serde_json::{json, Value};

/// A vector number: a JSON number, or the strings "NaN", "Infinity", "-Infinity".
fn number(value: &Value) -> f64 {
    match value {
        Value::String(text) if text == "NaN" => f64::NAN,
        Value::String(text) if text == "Infinity" => f64::INFINITY,
        Value::String(text) if text == "-Infinity" => f64::NEG_INFINITY,
        _ => value.as_f64().unwrap_or_else(|| panic!("not a vector number: {value}")),
    }
}

fn optional(value: &Value) -> Option<f64> {
    (!value.is_null()).then(|| number(value))
}

/// Encode as the vectors do. JSON has no -0, so a signed zero is written as 0.
fn encode(value: Option<f64>) -> Value {
    let Some(n) = value else { return Value::Null };
    if n.is_nan() {
        json!("NaN")
    } else if n.is_infinite() {
        json!(if n > 0.0 { "Infinity" } else { "-Infinity" })
    } else if n == 0.0 {
        json!(0.0)
    } else {
        json!(n)
    }
}

/// Compare as the JSON would: numbers by value, so 0 and 0.0 are equal.
fn same(actual: &Value, expected: &Value) -> bool {
    match (actual, expected) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Object(a), Value::Object(b)) => a.len() == b.len() && a.iter().all(|(k, v)| b.get(k).is_some_and(|w| same(v, w))),
        _ => actual == expected,
    }
}

#[test]
fn replay_peer_budget_vectors() {
    let vectors: Value = serde_json::from_str(include_str!("../../vectors/peer-budget.json")).unwrap();
    let cases = vectors["cases"].as_array().unwrap();
    assert!(cases.len() > 400);
    let mut seen = std::collections::BTreeMap::new();
    for case in cases {
        let input = &case["input"];
        let function = case["fn"].as_str().unwrap();
        *seen.entry(function).or_insert(0) += 1;
        let actual = match function {
            "percentile" => {
                let values: Vec<f64> = input["values"].as_array().unwrap().iter().map(number).collect();
                encode(percentile(&values, number(&input["fraction"])))
            }
            "originRecoveryReserveMs" => encode(Some(origin_recovery_reserve_ms(
                number(&input["reserveMs"]),
                optional(&input["originP90"]),
            ))),
            "durationMsOf" => encode(duration_ms_of(optional(&input["duration"]))),
            "sustainableWait" => {
                let (origin_recovery_ms, sustainable_ms) = sustainable_wait(optional(&input["durationMs"]), optional(&input["originP90"]));
                json!({ "originRecoveryMs": encode(origin_recovery_ms), "sustainableMs": encode(Some(sustainable_ms)) })
            }
            "bufferedPeerBudget" => {
                let (uncapped_ms, budget_ms) = buffered_peer_budget(&BufferedGeometry {
                    playable_end: number(&input["playableEnd"]),
                    current_time: number(&input["currentTime"]),
                    origin_reserve_ms: number(&input["originReserveMs"]),
                    origin_fallback_ms: number(&input["originFallbackMs"]),
                    sustainable_ms: number(&input["sustainableMs"]),
                });
                json!({ "uncappedMs": encode(Some(uncapped_ms)), "budgetMs": encode(Some(budget_ms)) })
            }
            "unattachedPeerBudget" => encode(Some(unattached_peer_budget(
                number(&input["originFallbackMs"]),
                number(&input["sustainableMs"]),
            ))),
            other => panic!("unknown budget function {other}"),
        };
        assert!(
            same(&actual, &case["expected"]),
            "{function} {input}: Rust {actual}, JavaScript {}",
            case["expected"]
        );
    }
    assert_eq!(seen.len(), 6, "every budget function has vectors: {seen:?}");
}

#[test]
fn javascript_number_semantics() {
    use relayswarm_proto::budget::{js_max, js_min, js_round};
    assert!(js_max(0.0, f64::NAN).is_nan() && js_min(f64::NAN, 1.0).is_nan());
    assert!(js_max(-0.0, 0.0).is_sign_positive() && js_min(0.0, -0.0).is_sign_negative());
    assert_eq!(js_round(2.5), 3.0);
    assert_eq!(js_round(-2.5), -2.0);
    assert!(js_round(-0.4).is_sign_negative() && js_round(-0.4) == 0.0);
    assert_eq!(js_round(0.499_999_999_999_999_94), 0.0);
    assert_eq!(js_round(1e15 + 0.5), 1e15 + 1.0);
}
