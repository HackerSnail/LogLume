//! Trim shared edges, then search bounded edit paths. If the edit distance
//! is large, split at increasing unique line pairs (patience anchors). A
//! remaining expensive gap is reported as one replacement, never discarded.
use super::{check, Change, CoreError, Lines, Options};
use std::borrow::Cow;
use std::collections::HashMap;

const MAX_DISTANCE: usize = 1024;
const WORK: usize = 16_000_000;
type Token = u32;
type Pair = (usize, usize);

fn key(line: &str, options: Options) -> (Cow<'_, str>, bool) {
    let body = line.strip_suffix('\n').unwrap_or(line);
    let mut value = Cow::Borrowed(body);
    if options.ignore_space {
        let trimmed = body.trim();
        value = Cow::Borrowed(trimmed);
        if trimmed.contains(|c: char| c != ' ' && c.is_whitespace()) || trimmed.contains("  ") {
            let mut s = String::with_capacity(trimmed.len());
            for word in trimmed.split_whitespace() {
                if !s.is_empty() {
                    s.push(' ');
                }
                s.push_str(word);
            }
            value = Cow::Owned(s);
        }
    }
    if options.ignore_case {
        if value.is_ascii() {
            if value.as_bytes().iter().any(u8::is_ascii_uppercase) {
                value.to_mut().make_ascii_lowercase();
            }
        } else {
            value = Cow::Owned(value.to_lowercase());
        }
    }
    (value, body.len() < line.len())
}

/// Intern by value (not just the hash). Zero only occurs on the second
/// side, so two unrelated lines can never be paired by a hash collision.
fn tokens(
    a: &Lines,
    b: &Lines,
    start: usize,
    suffix: usize,
    options: Options,
    running: &impl Fn() -> bool,
) -> Result<(Vec<Token>, Vec<Token>, usize), CoreError> {
    if a.len() > b.len() {
        let (b, a, n) = tokens(b, a, start, suffix, options, running)?;
        return Ok((a, b, n));
    }
    let mut table = HashMap::new();
    let mut left = Vec::with_capacity(a.len() - start - suffix);
    let mut right = Vec::with_capacity(b.len() - start - suffix);
    for i in start..a.len() - suffix {
        if i % 1024 == 0 {
            check(running)?;
        }
        let next = table.len() as Token + 1;
        left.push(*table.entry(key(a.line(i), options)).or_insert(next));
    }
    for i in start..b.len() - suffix {
        if i % 1024 == 0 {
            check(running)?;
        }
        right.push(*table.get(&key(b.line(i), options)).unwrap_or(&0));
    }
    Ok((left, right, table.len() + 1))
}

pub(super) fn changes(
    left: &Lines,
    right: &Lines,
    options: Options,
    running: &impl Fn() -> bool,
) -> Result<(Vec<Change>, bool), CoreError> {
    // The common case of a small edit in a long file needs no index of the
    // surrounding text, and neither does an equal pair.
    let n = left.len().min(right.len());
    let mut start = 0;
    while start < n && left.line(start) == right.line(start) {
        start += 1;
        if start % 4096 == 0 {
            check(running)?;
        }
    }
    let mut suffix = 0;
    while suffix < n - start
        && left.line(left.len() - suffix - 1) == right.line(right.len() - suffix - 1)
    {
        suffix += 1;
        if suffix % 4096 == 0 {
            check(running)?;
        }
    }
    let mut plan = Plan {
        edits: Vec::new(),
        work: WORK,
        coarse: false,
    };
    if start + suffix == n {
        plan.push(start, start, left.len() - n, right.len() - n);
    } else {
        let (a, b, distinct) = tokens(left, right, start, suffix, options, running)?;
        if a.iter().all(|&id| id == 0) || b.iter().all(|&id| id == 0) {
            plan.push(start, start, a.len(), b.len());
        } else {
            plan.gap(&a, &b, (start, start), Some(distinct), running)?;
        }
    }
    // A removed line just before a newly terminated EOF would otherwise
    // appear paired with the last line and leave its counterpart orphaned.
    // Retain the newline edit in the patch, with its own aligned row.
    if let Some(last) = plan.edits.last_mut() {
        if last.old != last.new
            && last.old.min(last.new) > 0
            && last.left + last.old == left.len()
            && last.right + last.new == right.len()
        {
            let x = left.len() - 1;
            let y = right.len() - 1;
            let a = left.line(x);
            let b = right.line(y);
            if a.ends_with('\n') != b.ends_with('\n') && key(a, options).0 == key(b, options).0 {
                last.old -= 1;
                last.new -= 1;
                plan.edits.push(Change {
                    left: x,
                    right: y,
                    old: 1,
                    new: 1,
                    row: 0,
                });
            }
        }
    }
    Ok((plan.edits, plan.coarse))
}

struct Plan {
    edits: Vec<Change>,
    work: usize,
    coarse: bool,
}

impl Plan {
    fn push(&mut self, left: usize, right: usize, old: usize, new: usize) {
        if old == 0 && new == 0 {
            return;
        }
        if let Some(prev) = self.edits.last_mut() {
            if prev.left + prev.old == left && prev.right + prev.new == right {
                prev.old += old;
                prev.new += new;
                return;
            }
        }
        self.edits.push(Change {
            left,
            right,
            old,
            new,
            row: 0,
        });
    }

    fn gap(
        &mut self,
        a: &[Token],
        b: &[Token],
        origin: Pair,
        distinct: Option<usize>,
        running: &impl Fn() -> bool,
    ) -> Result<(), CoreError> {
        check(running)?;
        let prefix = a.iter().zip(b).take_while(|(x, y)| x == y).count();
        let suffix = a[prefix..]
            .iter()
            .rev()
            .zip(b[prefix..].iter().rev())
            .take_while(|(x, y)| x == y)
            .count();
        let a = &a[prefix..a.len() - suffix];
        let b = &b[prefix..b.len() - suffix];
        let (x, y) = (origin.0 + prefix, origin.1 + prefix);
        if a.is_empty() || b.is_empty() || (a.len() == 1 && b.len() == 1) {
            self.push(x, y, a.len(), b.len());
            return Ok(());
        }
        if let Some(trace) = path(a, b, &mut self.work, running)? {
            self.retrace(&trace, (x, y), (a.len(), b.len()));
            return Ok(());
        }
        if let Some(n) = distinct {
            let anchors = unique_pairs(a, b, n, running)?;
            if !anchors.is_empty() {
                let (mut i, mut j) = (0, 0);
                for (p, q) in anchors {
                    if i < p || j < q {
                        self.gap(&a[i..p], &b[j..q], (x + i, y + j), None, running)?;
                    }
                    i = p + 1;
                    j = q + 1;
                }
                return self.gap(&a[i..], &b[j..], (x + i, y + j), None, running);
            }
        }
        self.coarse |= !a.iter().all(|&id| id == 0) && !b.iter().all(|&id| id == 0);
        self.push(x, y, a.len(), b.len());
        Ok(())
    }

    fn retrace(&mut self, trace: &[Vec<usize>], origin: Pair, end: Pair) {
        let mut edits = Vec::with_capacity(trace.len());
        let mut deletes = (trace.len() - 1 + end.0 - end.1) / 2;
        for prev in trace.iter().rev().skip(1) {
            let old = usize::from(from_delete(prev, deletes));
            deletes -= old;
            let x = prev[deletes];
            let y = x + prev.len() - 1 - 2 * deletes;
            edits.push((origin.0 + x, origin.1 + y, old));
        }
        for (x, y, old) in edits.into_iter().rev() {
            self.push(x, y, old, 1 - old);
        }
    }
}

// Index a frontier by deletions j instead of the signed diagonal 2*j - d.
// At each edit distance d only d + 1 endpoints need to be retained.
fn from_delete(prev: &[usize], j: usize) -> bool {
    j > 0 && (j == prev.len() || prev[j - 1] >= prev[j])
}

fn path(
    a: &[Token],
    b: &[Token],
    work: &mut usize,
    running: &impl Fn() -> bool,
) -> Result<Option<Vec<Vec<usize>>>, CoreError> {
    if a.len().abs_diff(b.len()) > MAX_DISTANCE {
        return Ok(None);
    }
    // gap() already removed the common prefix.
    let mut trace = vec![vec![0]];
    for d in 1..=MAX_DISTANCE.min(a.len() + b.len()) {
        check(running)?;
        if *work < d + 1 {
            return Ok(None);
        }
        *work -= d + 1;
        let prev = &trace[d - 1];
        let mut row = Vec::with_capacity(d + 1);
        for j in 0..=d {
            let mut x = if from_delete(prev, j) {
                prev[j - 1] + 1
            } else {
                prev[j]
            };
            let mut y = x + d - 2 * j;
            let start = x;
            while x < a.len() && y < b.len() && a[x] == b[y] {
                x += 1;
                y += 1;
            }
            *work = work.saturating_sub(x - start);
            row.push(x);
            if x == a.len() && y == b.len() {
                trace.push(row);
                return Ok(Some(trace));
            }
        }
        trace.push(row);
    }
    Ok(None)
}

/// Longest increasing subsequence of right positions for lines that occur
/// once on each side. The result can split even million-line replacements.
fn unique_pairs(
    a: &[Token],
    b: &[Token],
    n: usize,
    running: &impl Fn() -> bool,
) -> Result<Vec<Pair>, CoreError> {
    const NONE: u32 = u32::MAX;
    const MANY: u32 = NONE - 1;
    let mut positions = vec![[NONE; 2]; n];
    for (side, tokens) in [a, b].into_iter().enumerate() {
        for (i, &token) in tokens.iter().enumerate() {
            if i % 4096 == 0 {
                check(running)?;
            }
            let slot = &mut positions[token as usize][side];
            *slot = if *slot == NONE { i as u32 } else { MANY };
        }
    }
    let mut tails: Vec<(u32, u32)> = Vec::new();
    let mut previous = vec![NONE; a.len()];
    for (i, &token) in a.iter().enumerate() {
        if i % 4096 == 0 {
            check(running)?;
        }
        let [left, right] = positions[token as usize];
        if left >= MANY || right >= MANY {
            continue;
        }
        let index = tails.partition_point(|&(y, _)| y < right);
        if index > 0 {
            previous[i] = tails[index - 1].1;
        }
        if index == tails.len() {
            tails.push((right, left));
        } else {
            tails[index] = (right, left);
        }
    }
    let mut result = Vec::with_capacity(tails.len());
    let mut current = tails.last().map_or(NONE, |&(_, x)| x);
    while current != NONE {
        let i = current as usize;
        result.push((i, positions[a[i] as usize][1] as usize));
        current = previous[i];
    }
    result.reverse();
    Ok(result)
}
