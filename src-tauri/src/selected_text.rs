// Read the text selected in the app that has the focus.
//
// On Windows this replaces `selection::get_text`, which reads through UI Automation and otherwise
// presses Ctrl+C while the user still holds the shortcut's keys. It releases them in software, but
// the user's finger is still on Alt: the key repeats and its release then reaches the app as a tap
// of Alt alone. Chrome moves the focus to its menu button on that tap, so the next Ctrl+C copies
// nothing and a Ctrl+V pastes nowhere, until the user clicks into the page again. Here the copy
// waits until the keys are let go, and waits longer for the app to put the text on the clipboard.

pub fn read(action: &'static str, then: fn(Option<isize>, String)) {
    log::info!("Selection: {action} requested");
    let source = crate::replace::foreground_window();
    #[cfg(not(target_os = "windows"))]
    then(source, selection::get_text());
    #[cfg(target_os = "windows")]
    windows_impl::read(action, source, then);
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use log::{info, warn};
    use std::error::Error;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };
    use windows::Win32::System::DataExchange::{GetClipboardOwner, GetClipboardSequenceNumber};
    use windows::Win32::UI::Accessibility::{
        CUIAutomation8, IUIAutomation2, IUIAutomationTextPattern, UIA_DocumentControlTypeId,
        UIA_EditControlTypeId, UIA_TextPatternId, UIA_WindowControlTypeId,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

    // How long the user may take to let go of the shortcut
    const RELEASE_TIMEOUT: Duration = Duration::from_millis(1500);
    const AUTOMATION_TIMEOUT: Duration = Duration::from_millis(500);
    // How long an app may take to answer Ctrl+C; a busy web page can take more than 100 ms
    const COPY_TIMEOUT: Duration = Duration::from_millis(800);
    // Includes waiting for a previous copy, saving the clipboard and any delayed rendering.
    const CLIPBOARD_TIMEOUT: Duration = Duration::from_millis(2200);
    const POLL: Duration = Duration::from_millis(10);

    fn foreground() -> isize {
        unsafe { GetForegroundWindow() }.0 as isize
    }

    fn still_focused(window: isize, mut active: impl FnMut() -> isize) -> bool {
        if window == 0 {
            return false;
        }
        // GetForegroundWindow can be null during activation. Give the original window a few
        // polls to return, but never wait through an actual switch to another window.
        for _ in 0..6 {
            let now = active();
            if now != 0 {
                return now == window;
            }
            std::thread::sleep(POLL);
        }
        false
    }

    // Per-call COM timeouts don't bound activation, cleanup, or a sequence of provider calls.
    // Only the receiver can deliver a selection. A late result has nowhere to go.
    fn within(
        timeout: Duration,
        read: impl FnOnce() -> Result<String, Box<dyn Error>> + Send + 'static,
    ) -> Result<String, Box<dyn Error>> {
        let (send, receive) = std::sync::mpsc::channel();
        std::thread::Builder::new().spawn(move || {
            let _ = send.send(read().map_err(|e| e.to_string()));
        })?;
        Ok(receive.recv_timeout(timeout)??)
    }

    // Hotkeys run on the window event loop. Keep blocking UI Automation and clipboard work off it.
    // A second press supersedes a slow first one, including one from the other selection hotkey.
    pub fn read(action: &'static str, source: Option<isize>, then: fn(Option<isize>, String)) {
        static LATEST: AtomicU64 = AtomicU64::new(0);
        let request = LATEST.fetch_add(1, Ordering::SeqCst) + 1;
        let window = source.unwrap_or_else(foreground);
        std::thread::spawn(move || {
            let started = Instant::now();
            let current = move || {
                still_focused(window, foreground) && LATEST.load(Ordering::SeqCst) == request
            };
            let captured = capture(
                current,
                wait_for_keys_released,
                || within(AUTOMATION_TIMEOUT, by_automation),
                || {
                    copy_within(CLIPBOARD_TIMEOUT, current, move |active| {
                        by_clipboard(window, active)
                    })
                },
            );
            let latest = LATEST.load(Ordering::SeqCst) == request;
            if let Some(text) = delivery(window, latest, captured) {
                let outcome = if window == 0 {
                    "unreadable (no foreground window)"
                } else if text.trim().is_empty() {
                    "unreadable"
                } else {
                    "captured"
                };
                info!(
                    "Selection #{request}: {action} {outcome} after {:?}",
                    started.elapsed()
                );
                then(source, text);
            } else {
                let reason = if !latest {
                    "superseded"
                } else {
                    "focus changed"
                };
                info!(
                    "Selection #{request}: {action} cancelled ({reason}) after {:?}",
                    started.elapsed()
                );
            }
        });
    }

    // With no foreground at the instant of the shortcut we cannot safely read from any
    // window. Offer an empty input. An actual switch away from a known source still cancels.
    fn delivery(window: isize, latest: bool, captured: Option<String>) -> Option<String> {
        if !latest {
            None
        } else if window == 0 {
            Some(String::new())
        } else {
            captured
        }
    }

    // None cancels a request without stealing focus. Some("") reports an unreadable selection.
    fn capture(
        current: impl Fn() -> bool,
        released: impl FnOnce() -> bool,
        automation: impl FnOnce() -> Result<String, Box<dyn Error>>,
        copy: impl FnOnce() -> Result<String, Box<dyn Error>>,
    ) -> Option<String> {
        let can_copy = released();
        if !current() {
            return None;
        }
        let selection = automation();
        if !current() {
            return None;
        }
        match selection {
            Ok(text) if !text.is_empty() => return Some(text),
            Ok(_) => info!("Selection: UI Automation found no selected text"),
            Err(e) => info!("Selection: UI Automation failed: {}", e),
        }
        if !can_copy {
            warn!("Selection: keys still down, skipping Ctrl+C");
            return Some(String::new());
        }
        let text = match copy() {
            Ok(text) => text,
            Err(e) => {
                warn!("Selection: copying failed: {}", e);
                String::new()
            }
        };
        current().then_some(text)
    }

    // Do not mix a simulated Ctrl+C with a shortcut or typing. Windows also reports unrelated
    // virtual keys (media controls, gamepads, IME processing) that need never be released here.
    fn any_key_down(down: impl FnMut(i32) -> bool) -> bool {
        use windows::Win32::UI::Input::KeyboardAndMouse::*;
        (VK_BACK.0..=VK_CAPITAL.0)
            .chain([VK_ESCAPE.0])
            .chain(VK_SPACE.0..=VK_F24.0)
            .chain(VK_LSHIFT.0..=VK_RMENU.0)
            .chain(VK_OEM_1.0..=VK_OEM_3.0)
            .chain(VK_OEM_4.0..=VK_OEM_8.0)
            .chain([VK_OEM_102.0])
            .map(i32::from)
            .any(down)
    }

    fn key_down(vk: i32) -> bool {
        unsafe { GetAsyncKeyState(vk) < 0 }
    }

    // UI Automation can still read a selection after a timeout. Only the copy requires key-up.
    fn wait_for_keys_released() -> bool {
        let start = Instant::now();
        while any_key_down(key_down) {
            if start.elapsed() > RELEASE_TIMEOUT {
                return false;
            }
            std::thread::sleep(POLL);
        }
        true
    }

    // Edge, Chrome with accessibility on, and UWP apps. Nothing is pressed.
    fn by_automation() -> Result<String, Box<dyn Error>> {
        // At most one provider thread can be stuck. Subsequent requests can still use Ctrl+C.
        static PROVIDER: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = PROVIDER.try_lock().map_err(|_| "provider still busy")?;
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok()? };
        let result = automation_selection();
        unsafe { CoUninitialize() };
        result
    }

    // A link or other focused child in a web view may have no TextPattern of its own. Look up
    // its parents, never its siblings. Stop at the first pattern even for an empty selection.
    fn text_pattern<E, P>(
        focused: E,
        pattern: impl Fn(&E) -> Option<P>,
        parent: impl Fn(&E) -> Option<E>,
    ) -> Option<P> {
        let mut node = focused;
        for _ in 0..12 {
            if let Some(found) = pattern(&node) {
                return Some(found);
            }
            node = parent(&node)?;
        }
        None
    }

    fn automation_selection() -> Result<String, Box<dyn Error>> {
        let automation: IUIAutomation2 =
            unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_ALL) }?;
        // A hung accessibility provider must not hold up the copy fallback for many seconds.
        unsafe {
            automation.SetConnectionTimeout(400)?;
            automation.SetTransactionTimeout(400)?;
        }
        let element = unsafe { automation.GetFocusedElement() }?;
        let walker = unsafe { automation.RawViewWalker() }?;
        let pattern: IUIAutomationTextPattern = text_pattern(
            element,
            |node| unsafe { node.GetCurrentPatternAs(UIA_TextPatternId) }.ok(),
            |node| {
                // A different control or an outer page can have an unrelated selection.
                let kind = unsafe { node.CurrentControlType() }.ok()?;
                if [
                    UIA_EditControlTypeId,
                    UIA_DocumentControlTypeId,
                    UIA_WindowControlTypeId,
                ]
                .contains(&kind)
                {
                    return None;
                }
                unsafe { walker.GetParentElement(node) }.ok()
            },
        )
        .ok_or("no accessible text control")?;
        let ranges = unsafe { pattern.GetSelection() }?;
        let mut text = String::new();
        for i in 0..unsafe { ranges.Length() }? {
            let range = unsafe { ranges.GetElement(i) }?;
            text.push_str(&unsafe { range.GetText(-1) }?.to_string());
        }
        Ok(text.trim().to_string())
    }

    fn press_copy() -> Result<(), String> {
        use enigo::{
            Direction::{Click, Press, Release},
            Enigo, Key, Keyboard, Settings,
        };

        let mut enigo = Enigo::new(&Settings::default()).map_err(|e| e.to_string())?;
        enigo.key(Key::Control, Press).map_err(|e| e.to_string())?;
        let pressed = enigo.key(Key::C, Click).map_err(|e| e.to_string());
        let _ = enigo.key(Key::Control, Release);
        pressed
    }

    fn sequence() -> u32 {
        unsafe { GetClipboardSequenceNumber() }
    }

    fn process_id(window: HWND) -> u32 {
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) };
        pid
    }

    fn can_restore(focused: bool, source_pid: u32, owner_pid: u32) -> bool {
        // Helpers and ownerless copies are common. Once focus moves, require positive attribution.
        focused || (source_pid != 0 && source_pid == owner_pid)
    }

    // EmptyClipboard can advance the sequence before the application has provided text.
    // Wait for a readable, consistent version, including when copying the same words twice.
    fn read_copy(
        before: u32,
        mut current: impl FnMut() -> u32,
        mut read: impl FnMut() -> Result<String, arboard::Error>,
        mut wait: impl FnMut() -> bool,
    ) -> Result<(u32, Option<String>), &'static str> {
        loop {
            let version = current();
            let changed = version != 0 && version != before;
            if changed {
                if let Ok(text) = read() {
                    if !text.is_empty() && version == current() {
                        return Ok((version, Some(text)));
                    }
                }
            }
            if !wait() {
                return if changed {
                    Ok((version, None))
                } else {
                    Err("nothing was copied")
                };
            }
        }
    }

    fn previous_contents<T>(
        mut read: impl FnMut() -> Result<T, arboard::Error>,
        mut retry: impl FnMut() -> bool,
    ) -> Result<Option<T>, arboard::Error> {
        loop {
            match read() {
                Ok(item) => return Ok(Some(item)),
                Err(arboard::Error::ContentNotAvailable) => return Ok(None),
                Err(arboard::Error::ClipboardOccupied) if retry() => continue,
                Err(e) => return Err(e),
            }
        }
    }

    fn copy_within(
        timeout: Duration,
        current: impl Fn() -> bool + Send + 'static,
        copy: impl FnOnce(&dyn Fn() -> bool) -> Result<String, Box<dyn Error>> + Send + 'static,
    ) -> Result<String, Box<dyn Error>> {
        // Windows can block inside a clipboard read. If it returns after our deadline, never
        // send a late Ctrl+C. An already-issued copy still gets to restore the clipboard.
        let deadline = Instant::now() + timeout;
        within(timeout, move || {
            copy(&|| current() && Instant::now() < deadline)
        })
    }

    // Almost every app: press Ctrl+C and read the clipboard, then give it back what it held
    fn by_clipboard(window: isize, current: impl Fn() -> bool) -> Result<String, Box<dyn Error>> {
        let _guard = loop {
            if !current() {
                return Err("copy cancelled before acquiring clipboard".into());
            }
            match crate::clipboard::CLIPBOARD_USE.try_lock() {
                Ok(guard) => break guard,
                Err(std::sync::TryLockError::WouldBlock) => std::thread::sleep(POLL),
                Err(_) => return Err("clipboard lock poisoned".into()),
            }
        };
        // Use Tauri's own clipboard mutex so a previous translation's auto-copy cannot land
        // between the sequence snapshot and our read.
        let manager = crate::APP.get().unwrap().clipboard_manager();
        let mut locked = manager
            .clipboard
            .lock()
            .map_err(|_| "clipboard unavailable")?;
        let clipboard = locked.as_mut().map_err(|e| e.to_string())?;
        let source_pid = process_id(HWND(window as _));
        // A clipboard manager can briefly hold the clipboard before Ctrl+C too. Only a missing
        // format is safe to treat as absent. Don't discard the user's contents on a read error.
        let start = Instant::now();
        let retry = || {
            if start.elapsed() >= Duration::from_millis(300) || !current() {
                return false;
            }
            std::thread::sleep(POLL);
            true
        };
        let old_text = previous_contents(|| clipboard.get_text(), retry)?;
        let old_image = if old_text.is_none() {
            previous_contents(|| clipboard.get_image(), retry)?
        } else {
            None
        };
        // Reading the previous contents can itself advance the sequence (delayed rendering).
        let before = sequence();
        if !current() || any_key_down(key_down) || sequence() != before {
            return Err("focus, keys or clipboard changed before copy".into());
        }
        press_copy()?;

        // Finish restoring this copy before a newer press in the same window gets the lock.
        let start = Instant::now();
        let (copied, new_text) = read_copy(
            before,
            sequence,
            || clipboard.get_text(),
            || {
                if start.elapsed() > COPY_TIMEOUT || !still_focused(window, foreground) {
                    return false;
                }
                std::thread::sleep(POLL);
                true
            },
        )?;

        let owner_pid = unsafe { GetClipboardOwner() }.map(process_id).unwrap_or(0);
        if !can_restore(foreground() == window, source_pid, owner_pid) {
            return Err("focus changed during copy".into());
        }

        // On Windows these builders open the clipboard. Check the sequence while holding it
        // so a later copy is never overwritten. Restoration failure needn't lose the selection.
        let restored = if let Some(old_text) = old_text {
            let writer = clipboard.set();
            (sequence() == copied).then(|| writer.text(old_text))
        } else if let Some(old_image) = old_image {
            let writer = clipboard.set();
            (sequence() == copied).then(|| writer.image(old_image))
        } else {
            let writer = clipboard.clear_with();
            (sequence() == copied).then(|| writer.default())
        };
        if let Some(Err(e)) = restored {
            warn!("Selection: could not restore clipboard: {}", e);
        }
        Ok(new_text
            .ok_or("what was copied is not text")?
            .trim()
            .to_string())
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::cell::Cell;

        #[test]
        fn a_shortcut_without_an_initial_foreground_gets_only_manual_input() {
            let result = capture(
                || still_focused(0, || 23),
                || true,
                || panic!("never read another window"),
                || panic!("never copy from another window"),
            );
            assert_eq!(delivery(0, true, result), Some(String::new()));
            assert_eq!(delivery(0, false, None), None);
            assert_eq!(delivery(42, true, None), None);
            assert_eq!(delivery(42, false, Some("superseded".into())), None);
        }

        #[test]
        fn a_gap_in_activation_may_only_resolve_to_the_original_window() {
            let mut temporary = [0, 0, 42].into_iter();
            assert!(still_focused(42, || temporary.next().unwrap()));
            let mut switched = [0, 7, 42].into_iter();
            assert!(!still_focused(42, || switched.next().unwrap()));
            assert!(!still_focused(0, || 0));
        }

        #[test]
        fn a_blocked_clipboard_read_cannot_send_ctrl_c_after_timeout() {
            let (send, receive) = std::sync::mpsc::channel();
            let result = copy_within(
                Duration::from_millis(10),
                || true,
                move |current| {
                    std::thread::sleep(Duration::from_millis(75));
                    send.send(current()).unwrap();
                    Ok("too late".into())
                },
            );
            assert!(result.is_err());
            assert!(!receive.recv_timeout(Duration::from_secs(1)).unwrap());
        }

        #[test]
        fn a_busy_clipboard_before_copy_does_not_lose_the_shortcut_or_the_old_contents() {
            let mut reads = [Err(arboard::Error::ClipboardOccupied), Ok("saved")].into_iter();
            let saved = previous_contents(|| reads.next().unwrap(), || true);
            assert_eq!(saved.unwrap(), Some("saved"));
        }

        #[test]
        fn an_unreadable_backup_is_not_an_empty_clipboard() {
            for error in [
                arboard::Error::ClipboardOccupied,
                arboard::Error::ConversionFailure,
            ] {
                let mut reads = [Err::<String, _>(error)].into_iter();
                assert!(previous_contents(|| reads.next().unwrap(), || false).is_err());
            }
        }

        #[test]
        fn a_stalled_provider_cannot_prevent_copy_or_deliver_a_late_selection() {
            let result = capture(
                || true,
                || true,
                || {
                    within(Duration::from_millis(10), || {
                        std::thread::sleep(Duration::from_millis(100));
                        Ok("too late".into())
                    })
                },
                || Ok("current copy".into()),
            );
            assert_eq!(result.as_deref(), Some("current copy"));
        }

        #[test]
        fn a_focused_child_can_expose_its_selection_on_the_enclosing_document() {
            let result = capture(
                || true,
                || true,
                || {
                    let text = text_pattern(
                        "link",
                        |node| (*node == "document").then_some("selected words"),
                        |node| match *node {
                            "link" => Some("paragraph"),
                            "paragraph" => Some("document"),
                            _ => None,
                        },
                    );
                    Ok(text.unwrap_or_default().into())
                },
                || Ok(String::new()),
            );
            assert_eq!(result.as_deref(), Some("selected words"));
        }

        #[test]
        fn an_empty_edit_does_not_take_a_selection_from_an_outer_document() {
            let text = text_pattern("edit", |_| Some(""), |_| panic!("stay in the edit"));
            assert_eq!(text, Some(""));
        }

        #[test]
        fn copy_waits_for_typing_and_modifiers_but_not_unrelated_virtual_keys() {
            use windows::Win32::UI::Input::KeyboardAndMouse::*;
            for key in [
                VK_MENU, VK_SHIFT, VK_CONTROL, VK_C, VK_Q, VK_E, VK_LWIN, VK_RWIN,
            ] {
                assert!(any_key_down(|vk| vk == i32::from(key.0)));
            }
            for key in [
                VK_LBUTTON,
                VK_VOLUME_UP,
                VK_GAMEPAD_A,
                VK_PROCESSKEY,
                VK_PACKET,
            ] {
                assert!(!any_key_down(|vk| vk == i32::from(key.0)), "{key:?}");
            }
        }

        #[test]
        fn a_key_timeout_does_not_discard_a_readable_accessibility_selection() {
            let result = capture(
                || true,
                || false,
                || Ok("current selection".into()),
                || panic!("do not simulate Ctrl+C while keys are held"),
            );
            assert_eq!(result.as_deref(), Some("current selection"));
        }

        #[test]
        fn after_a_focus_change_only_restore_a_copy_owned_by_the_source() {
            assert!(can_restore(false, 42, 42));
            assert!(!can_restore(false, 42, 23));
            assert!(!can_restore(false, 0, 0));
            assert!(can_restore(true, 42, 0));
        }

        #[test]
        fn never_copies_while_the_shortcut_is_still_held() {
            let result = capture(
                || true,
                || false,
                || Ok(String::new()),
                || Ok("wrong".into()),
            );
            assert_eq!(result, Some(String::new()));
        }

        #[test]
        fn losing_focus_during_automation_cancels_both_paths() {
            for text in ["", "previous selection"] {
                let focused = Cell::new(true);
                let result = capture(
                    || focused.get(),
                    || true,
                    || {
                        focused.set(false);
                        Ok(text.into())
                    },
                    || panic!("must not copy from the next app"),
                );
                assert!(result.is_none());
            }
        }

        #[test]
        fn a_superseded_copy_cannot_open_a_window() {
            let active = Cell::new(true);
            let result = capture(
                || active.get(),
                || true,
                || Ok(String::new()),
                || {
                    active.set(false);
                    Ok("old".into())
                },
            );
            assert!(result.is_none());
        }

        #[test]
        fn waits_for_text_after_the_clipboard_is_emptied_or_busy() {
            let mut reads = [
                Err(arboard::Error::ClipboardOccupied),
                Err(arboard::Error::ContentNotAvailable),
                Ok(String::new()),
                Ok("current".into()),
            ]
            .into_iter();
            let mut polls = 0;
            let (_, text) = read_copy(
                11,
                || 12,
                || reads.next().unwrap(),
                || {
                    polls += 1;
                    polls < 5
                },
            )
            .unwrap();
            assert_eq!(text.unwrap(), "current");
        }

        #[test]
        fn unchanged_clipboard_is_never_a_selection() {
            let result = read_copy(5, || 5, || Ok("previous".into()), || false);
            assert!(result.is_err());
        }

        #[test]
        fn a_new_copy_can_have_the_same_text_as_before() {
            let (_, text) = read_copy(8, || 9, || Ok("same".into()), || false).unwrap();
            assert_eq!(text.unwrap(), "same");
        }

        #[test]
        fn retries_if_the_clipboard_changes_during_the_read() {
            let version = Cell::new(4);
            let (copied, text) = read_copy(
                3,
                || version.get(),
                || {
                    if version.replace(5) == 4 {
                        Ok("incomplete".into())
                    } else {
                        Ok("complete".into())
                    }
                },
                || true,
            )
            .unwrap();
            assert_eq!(copied, 5);
            assert_eq!(text.unwrap(), "complete");
        }
    }
}
