//! Replays `core/vectors/startup-policy.json`, written from the JavaScript
//! startup policy by `npm run proto:startup`: every case must give the
//! JavaScript's output.

use relayswarm_proto::startup::{
    ahead_window_extends, candidate_clears_recovery, candidate_last_reachable, contiguous_coverage, extension_admits, headroom_ms,
    headroom_releases, headroom_short, hook_can_wait, in_late_window, projected_service_ms, AheadWindow, Interval,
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

fn flag(value: &Value) -> bool {
    value.as_bool().unwrap_or_else(|| panic!("not a vector boolean: {value}"))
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
        (Value::Array(a), Value::Array(b)) => a.len() == b.len() && a.iter().zip(b).all(|(v, w)| same(v, w)),
        (Value::Object(a), Value::Object(b)) => a.len() == b.len() && a.iter().all(|(k, v)| b.get(k).is_some_and(|w| same(v, w))),
        _ => actual == expected,
    }
}

#[test]
fn replay_startup_policy_vectors() {
    let vectors: Value = serde_json::from_str(include_str!("../../vectors/startup-policy.json")).unwrap();
    let cases = vectors["cases"].as_array().unwrap();
    assert!(cases.len() > 1000);
    let mut seen = std::collections::BTreeMap::new();
    for case in cases {
        let a = &case["input"];
        let function = case["fn"].as_str().unwrap();
        *seen.entry(function).or_insert(0) += 1;
        let actual = match function {
            "contiguousCoverage" => {
                let intervals: Vec<Interval> = a["intervals"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|pair| Interval {
                        start: number(&pair[0]),
                        duration: number(&pair[1]),
                    })
                    .collect();
                let covered = contiguous_coverage(&intervals, number(&a["target"]));
                json!({ "start": encode(covered.start), "end": encode(covered.end), "used": covered.used })
            }
            "headroomMs" => encode(Some(headroom_ms(number(&a["coveredEnd"]), number(&a["target"])))),
            "headroomReleases" => json!(headroom_releases(
                number(&a["headroom"]),
                number(&a["recovery"]),
                flag(&a["hookPending"])
            )),
            "hookCanWait" => json!(hook_can_wait(number(&a["headroom"]), number(&a["remainingMs"]))),
            "inLateWindow" => json!(in_late_window(number(&a["now"]), number(&a["deadline"]), number(&a["entryAt"]))),
            "headroomShort" => json!(headroom_short(
                number(&a["coveredEnd"]),
                number(&a["target"]),
                number(&a["recovery"])
            )),
            "aheadWindowExtends" => json!(ahead_window_extends(&AheadWindow {
                begin: number(&a["begin"]),
                boundary: number(&a["boundary"]),
                last_start: number(&a["lastStart"]),
                end: number(&a["end"]),
                target: number(&a["target"]),
                remaining_ms: number(&a["remainingMs"]),
                recovery: number(&a["recovery"]),
            })),
            "extensionAdmits" => json!(extension_admits(
                number(&a["candidateStart"]),
                optional(&a["coveredEnd"]),
                flag(&a["ownCovered"]),
                a["futuresCovered"].as_u64().unwrap() as usize,
            )),
            "candidateClearsRecovery" => json!(candidate_clears_recovery(
                number(&a["start"]),
                number(&a["duration"]),
                number(&a["target"]),
                number(&a["recovery"]),
                number(&a["serviceMs"]),
            )),
            "candidateLastReachable" => json!(candidate_last_reachable(
                number(&a["start"]),
                number(&a["target"]),
                number(&a["remainingMs"]),
                optional(&a["successorStart"]),
            )),
            "projectedServiceMs" => encode(Some(projected_service_ms(
                number(&a["ttfbMs"]),
                number(&a["bodyMs"]),
                number(&a["size"]),
                number(&a["profileSize"]),
                number(&a["fallbackMs"]),
            ))),
            other => panic!("unknown startup function {other}"),
        };
        assert!(
            same(&actual, &case["expected"]),
            "{function} {a}: Rust {actual}, JavaScript {}",
            case["expected"]
        );
    }
    assert_eq!(seen.len(), 11, "every startup function has vectors: {seen:?}");
}

#[test]
fn late_window_follows_javascript_min() {
    // Math.min(3000, NaN) is NaN, so a NaN entry time never opens the window;
    // f64::min would ignore the NaN and open it.
    assert!(!in_late_window(11_000.0, 12_000.0, f64::NAN));
    assert!(in_late_window(9_000.0, 12_000.0, 0.0));
    assert!(!in_late_window(8_999.0, 12_000.0, 0.0));
    // A four-second lifetime clamps the lead to two seconds.
    assert!(in_late_window(2_000.0, 4_000.0, 0.0) && !in_late_window(1_999.0, 4_000.0, 0.0));
}
