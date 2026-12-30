import { invoke } from '@tauri-apps/api/tauri';
import { listen } from '@tauri-apps/api/event';

// Subscribe before reading the initial text. A request during startup supersedes the pending read.
// A null payload means capture failed. It is distinct from an empty text supplied by the API.
export function listenForText(event: string, command: string, start: (value: string | null) => void) {
    let active = true;
    let receivedEvent = false;
    const unlisten = listen<string | null>(event, ({ payload }) => {
        if (!active) return;
        receivedEvent = true;
        start(payload);
    });
    void unlisten.then(async () => {
        if (!active || receivedEvent) return;
        const text = await invoke<string | null>(command);
        if (active && !receivedEvent) start(text);
    });
    return () => {
        active = false;
        void unlisten.then((stop) => stop());
    };
}

// The backend shows and focuses the window, so that its test mode can keep the window from taking the focus
// (docs/agents/testing.md).
// Whether the backend's test mode is on.
export function isTestMode(): Promise<boolean> {
    return invoke('test_mode');
}

export function showWindow(): Promise<void> {
    return invoke('show_window');
}

export function focusWindow(): Promise<void> {
    return invoke('focus_window');
}
