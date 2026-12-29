//! A call Windows sometimes refuses only for a moment, made again after short waits: the MSIX's first
//! `StorageProviderSyncRootManager::Register` on a fresh runner answered *Element not found* now and then, and the
//! same build registered on the next try (desktop.yml; wiki features/desktop-apps § Releases, 1.8.1 and 1.11.0).

use std::time::Duration;

/// Calls `call` until it succeeds, fails with an error `transient` does not accept, or `waits` runs out, sleeping the
/// next wait before each retry. Gives back the value and how many calls it took, or the last error.
pub fn retry<T, E>(waits: &[Duration], transient: impl Fn(&E) -> bool, mut sleep: impl FnMut(Duration),
    mut call: impl FnMut() -> Result<T, E>) -> Result<(T, u32), E> {
    let mut calls = 0u32;
    loop {
        calls += 1;
        match call() {
            Ok(value) => return Ok((value, calls)),
            Err(error) => match waits.get(calls as usize - 1) {
                Some(&wait) if transient(&error) => sleep(wait),
                _ => return Err(error),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WAITS: [Duration; 3] = [Duration::from_millis(1), Duration::from_millis(2), Duration::from_millis(4)];

    fn run(answers: &[Result<u8, &'static str>]) -> (Result<(u8, u32), &'static str>, Vec<Duration>) {
        let mut slept = Vec::new();
        let mut next = answers.iter();
        let out = retry(&WAITS, |e: &&str| *e == "not found", |d| slept.push(d), || *next.next().expect("called too often"));
        (out, slept)
    }

    #[test]
    fn the_first_answer_when_it_succeeds() {
        assert_eq!(run(&[Ok(7)]), (Ok((7, 1)), vec![]));
    }

    #[test]
    fn a_transient_error_is_tried_again_after_each_wait() {
        assert_eq!(run(&[Err("not found"), Err("not found"), Ok(7)]), (Ok((7, 3)), WAITS[..2].to_vec()));
    }

    #[test]
    fn any_other_error_at_once() {
        assert_eq!(run(&[Err("not found"), Err("access denied")]), (Err("access denied"), WAITS[..1].to_vec()));
    }

    #[test]
    fn the_last_error_once_the_waits_run_out() {
        let answers = [Err("not found"); 4];
        assert_eq!(run(&answers), (Err("not found"), WAITS.to_vec()));
    }
}
