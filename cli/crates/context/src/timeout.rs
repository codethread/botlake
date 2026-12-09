use anyhow::{Result, anyhow};

/// Parses a Go-style duration for `--timeout`; the result is whole milliseconds, at least 1.
pub fn timeout_ms(raw: &str) -> Result<u64> {
    duration_ns(raw.strip_prefix('+').unwrap_or(raw))
        .filter(|&ns| (1_000_000..=i64::MAX as u64).contains(&ns))
        .map(|ns| ns / 1_000_000)
        .ok_or_else(|| anyhow!("invalid --timeout {raw:?}: expected a duration of at least 1ms"))
}

fn duration_ns(mut raw: &str) -> Option<u64> {
    let mut total = 0u64;
    while !raw.is_empty() {
        let (whole, rest) = split_digits(raw);
        let (fraction, rest) = rest
            .strip_prefix('.')
            .map(split_digits)
            .unwrap_or(("", rest));
        if whole.is_empty() && fraction.is_empty() {
            return None;
        }
        let unit_end = rest
            .find(|c: char| c == '.' || c.is_ascii_digit())
            .unwrap_or(rest.len());
        let unit = match &rest[..unit_end] {
            "ns" => 1,
            "us" | "µs" | "μs" => 1_000,
            "ms" => 1_000_000,
            "s" => 1_000_000_000,
            "m" => 60_000_000_000,
            "h" => 3_600_000_000_000,
            _ => return None,
        };
        let whole = if whole.is_empty() {
            0
        } else {
            whole.parse::<u64>().ok()?
        };
        let part = whole
            .checked_mul(unit)?
            .checked_add(fraction_ns(fraction, unit))?;
        total = total.checked_add(part)?;
        raw = &rest[unit_end..];
    }
    Some(total)
}

fn split_digits(raw: &str) -> (&str, &str) {
    raw.split_at(raw.len() - raw.trim_start_matches(|c: char| c.is_ascii_digit()).len())
}

// Go truncates each term to nanoseconds and uses float64 for the fractional
// conversion, accumulating digits only while they fit its precision limit.
fn fraction_ns(digits: &str, unit: u64) -> u64 {
    let mut fraction = 0u64;
    let mut scale = 1.0;
    for digit in digits.bytes() {
        if fraction > i64::MAX as u64 / 10 {
            break;
        }
        let next = 10 * fraction + u64::from(digit - b'0');
        if next > 1 << 63 {
            break;
        }
        fraction = next;
        scale *= 10.0;
    }
    (fraction as f64 * (unit as f64 / scale)) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn go_fraction_units_and_range() {
        for (input, ms) in [
            ("+.5s", 500),
            ("500µs500μs", 1),
            ("1.9999999ms", 1),
            ("2562047h47m16.854775807s", 9_223_372_036_854),
        ] {
            assert_eq!(timeout_ms(input).unwrap(), ms, "{input}");
        }
        for input in ["999999ns", "-1s", "2562047h47m16.854775808s"] {
            assert!(timeout_ms(input).is_err(), "{input}");
        }
    }
}
