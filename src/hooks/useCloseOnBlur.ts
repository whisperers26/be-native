import { listen } from '@tauri-apps/api/event';
import { appWindow } from '@tauri-apps/api/window';
import { useEffect } from 'react';
import type { MutableRefObject } from 'react';

export function useCloseOnBlur(enabled: boolean, requestEvent: string, lastFit?: MutableRefObject<number>) {
    // The window closes when it loses the focus, unless that is switched off or the window is pinned.
    useEffect(() => {
        if (!enabled) return;
        let timeout: ReturnType<typeof setTimeout> | null = null;
        let active = true;
        const cancel = () => {
            if (timeout) clearTimeout(timeout);
            timeout = null;
        };
        // Dragging the window loses the focus and gets it back at once (Windows), so the close waits a moment.
        const listeners = [
            listen('tauri://blur', () => {
                if (!active) return;
                cancel();
                // A new request can arrive while the old blur or the focus query is in flight.
                const pending = setTimeout(async () => {
                    if (!(await appWindow.isFocused()) && timeout === pending) void appWindow.close();
                }, 100);
                timeout = pending;
            }),
            listen(requestEvent, cancel),
            listen('tauri://focus', cancel),
            // A move by the user, who is dragging the window; not one the window's own fit made.
            listen('tauri://move', () => {
                if (!lastFit || performance.now() - lastFit.current > 300) cancel();
            }),
        ];
        return () => {
            active = false;
            cancel();
            for (const listener of listeners) void listener.then((f) => f());
        };
    }, [enabled, requestEvent, lastFit]);
}
