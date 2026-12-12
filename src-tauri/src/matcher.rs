//! Fuzzy / pinyin matching used for app search.
use pinyin::ToPinyin;

#[derive(Clone, Default, Debug)]
pub struct Keys {
    /// lower-cased name
    pub lname: String,
    /// lower-cased name without whitespace
    pub compact: String,
    /// full pinyin (Chinese chars) + alphanumerics, e.g. "微信" -> "weixin"
    pub full: String,
    /// initials, e.g. "微信" -> "wx", "Visual Studio Code" -> "vsc", "PowerShell" -> "ps"
    pub initials: String,
}

pub fn keys(name: &str) -> Keys {
    let mut full = String::new();
    let mut initials = String::new();
    let mut prev_alnum = false;
    let mut prev_lower = false;
    for ch in name.chars() {
        if let Some(p) = ch.to_pinyin() {
            full.push_str(p.plain());
            initials.push_str(p.first_letter());
            prev_alnum = false;
            prev_lower = false;
        } else if ch.is_alphanumeric() {
            let lower: String = ch.to_lowercase().collect();
            full.push_str(&lower);
            if !prev_alnum || (ch.is_uppercase() && prev_lower) {
                initials.push_str(&lower);
            }
            prev_alnum = true;
            prev_lower = ch.is_lowercase();
        } else {
            prev_alnum = false;
            prev_lower = false;
        }
    }
    let lname = name.to_lowercase();
    let compact = lname.chars().filter(|c| !c.is_whitespace()).collect();
    Keys {
        lname,
        compact,
        full,
        initials,
    }
}

/// Returns a score (higher is better) if `q` (already lower-cased) matches.
pub fn score(q: &str, k: &Keys) -> Option<i32> {
    if q.is_empty() {
        return Some(0);
    }
    let n = &k.lname;
    // Most queries have no spaces. Avoid allocating a string for each indexed entry.
    let compact;
    let qc = if q.contains(char::is_whitespace) {
        compact = q.chars().filter(|c| !c.is_whitespace()).collect::<String>();
        if compact.is_empty() {
            return None;
        }
        compact.as_str()
    } else {
        q
    };
    let base = if n == q {
        1000
    } else if n.starts_with(q) {
        900
    } else if k.initials == qc {
        860
    } else if k.initials.starts_with(qc) {
        800
    } else if k.full.starts_with(qc) {
        760
    } else if let Some(pos) = n.find(q) {
        let boundary = n[..pos]
            .chars()
            .last()
            .is_none_or(|c| !c.is_alphanumeric());
        if boundary {
            680
        } else {
            560
        }
    } else if k.full.contains(qc) {
        480
    } else if qc.chars().count() >= 2 && k.initials.contains(qc) {
        420
    } else if qc.chars().count() >= 2 {
        fuzzy(qc, &k.compact)?
    } else {
        return None;
    };
    Some(base - n.chars().count().min(60) as i32)
}

/// Subsequence match: every char of q appears in s in order.
fn fuzzy(q: &str, s: &str) -> Option<i32> {
    let mut it = s.chars().enumerate();
    let mut last: Option<usize> = None;
    let mut gaps = 0usize;
    for qc in q.chars() {
        loop {
            let (i, c) = it.next()?;
            if c == qc {
                if let Some(l) = last {
                    gaps += i - l - 1;
                }
                last = Some(i);
                break;
            }
        }
    }
    Some((300 - gaps as i32 * 8).max(120))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pinyin_and_initials() {
        let k = keys("微信");
        assert_eq!(k.full, "weixin");
        assert_eq!(k.initials, "wx");
        assert_eq!(score("w x", &k), score("wx", &k));
        assert_eq!(score("  ", &k), None);
        assert!(score("wx", &k).is_some());
        assert!(score("weix", &k).is_some());

        let k = keys("Visual Studio Code");
        assert_eq!(k.initials, "vsc");
        assert!(score("vsc", &k).unwrap() > score("code", &k).unwrap());

        let k = keys("PowerShell");
        assert_eq!(k.initials, "ps");
        assert!(score("zzz", &k).is_none());
    }
}
