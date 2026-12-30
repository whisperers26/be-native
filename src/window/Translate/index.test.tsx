import { NextUIProvider } from '@nextui-org/react';
import { exists, readDir, readTextFile } from '@tauri-apps/api/fs';
import { appWindow, currentMonitor } from '@tauri-apps/api/window';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { Provider } from 'jotai';
import { describe, expect, it, vi } from 'vitest';
import { fakeTauri } from '../../test/fake-tauri';
import { httpMock } from '../../test/http';
import { hover, motionStyles } from '../../test/overlay';
import { initEnv } from '../../utils/env';
import '../../i18n';

vi.hoisted(() => {
    (window as any).__TAURI_METADATA__ = { __windows: [{ label: 'translate' }], __currentWindow: { label: 'translate' } };
});

import Translate from './index';

vi.mock('@tauri-apps/api/fs', async (importOriginal) => {
    const api = await importOriginal<typeof import('@tauri-apps/api/fs')>();
    return {
        ...api,
        exists: vi.fn(api.exists),
        readDir: vi.fn(api.readDir),
        readTextFile: vi.fn(api.readTextFile),
    };
});
vi.mock('@tauri-apps/api/window', async (importOriginal) => {
    const api = await importOriginal<typeof import('@tauri-apps/api/window')>();
    return { ...api, currentMonitor: vi.fn(api.currentMonitor) };
});

describe('Translate window', () => {
    it('opens with a usable service when a configured plugin is gone', async () => {
        const configured = ['plugin_missing@abc', 'google'];
        fakeTauri.store.set('translate_service_list', configured);
        fakeTauri.store.set('collection_service_list', ['plugin_missing@def']);
        fakeTauri.command('get_text', () => 'first');
        httpMock.queue({ data: [[['一', 'first']], null, 'en'] });
        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );
        await screen.findByText('一');
        expect(await screen.findByText('Plugin unavailable')).toBeInTheDocument();
        expect(fakeTauri.calls.some(({ cmd }) => cmd === 'show_window')).toBe(true);
        expect(fakeTauri.store.get('translate_service_list')).toEqual(configured);
    });

    it('still shows a selection when an unrelated plugin manifest is broken', async () => {
        fakeTauri.store.set('translate_service_list', []);
        fakeTauri.command('get_text', () => 'selected text');
        vi.mocked(exists).mockResolvedValueOnce(true);
        vi.mocked(readDir).mockResolvedValueOnce([{ name: 'broken', path: 'plugins/translate/broken' }]);
        vi.mocked(readTextFile).mockResolvedValueOnce('{');
        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );
        await screen.findByDisplayValue('selected text');
        expect(fakeTauri.calls.some(({ cmd }) => cmd === 'show_window')).toBe(true);
    });

    it('does not restore a late result after switching to manual input', async () => {
        fakeTauri.command('test_mode', () => true);
        fakeTauri.command('get_text', () => 'first');
        const { fetchMock } = await import('../../test/http');
        let finish!: () => void;
        fetchMock.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = () => resolve({ ok: true, status: 200, data: [[['Stale', 'first']], null, 'en'] } as never);
                })
        );
        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );
        await vi.waitFor(() => expect(finish).toBeDefined());
        await act(async () => fakeTauri.emit('new_text', null));
        await act(async () => finish());
        expect(screen.queryByText('Stale')).not.toBeInTheDocument();
    });

    it('offers manual input after a missed selection without reusing the old result', async () => {
        fakeTauri.command('test_mode', () => true);
        fakeTauri.command('get_text', () => 'first');
        fakeTauri.store.set('hide_source', true);
        httpMock.queue({ data: [[['一', 'first']], null, 'en'] }, { data: [[['二', 'second']], null, 'en'] });
        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );
        await screen.findByText('一');
        await act(async () => fakeTauri.emit('new_text', null));
        const input = screen.getByPlaceholderText(/could not read the selection/i);
        expect(input).toHaveValue('');
        expect(input.closest('.hidden')).toBeNull();
        expect(screen.queryByText('一')).not.toBeInTheDocument();
        expect(httpMock.calls).toHaveLength(1);
        fireEvent.change(input, { target: { value: 'second' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        await screen.findByText('二');
        expect(httpMock.calls.map((call) => call.options?.query)).toMatchObject([{ q: 'first' }, { q: 'second' }]);
    });

    it('closes only on a blur that has not been superseded by new text', async () => {
        const close = vi.spyOn(appWindow, 'close');
        vi.spyOn(appWindow, 'isFocused').mockResolvedValue(false);
        fakeTauri.store.set('translate_service_list', []);
        fakeTauri.command('get_text', () => 'first');
        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );
        await screen.findByDisplayValue('first');
        vi.useFakeTimers();
        await act(async () => {
            fakeTauri.emit('tauri://blur', null);
            fakeTauri.emit('new_text', 'next');
            await vi.advanceTimersByTimeAsync(150);
        });
        expect(close).not.toHaveBeenCalled();
        fakeTauri.emit('tauri://blur', null);
        await vi.advanceTimersByTimeAsync(150);
        expect(close).toHaveBeenCalledOnce();
    });

    it('shows a reused popup before focusing it and leaves background translation hidden', async () => {
        fakeTauri.store.set('translate_service_list', []);
        fakeTauri.command('get_text', () => 'first');
        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );
        await screen.findByDisplayValue('first');
        const actions = () =>
            fakeTauri.calls.map(({ cmd }) => cmd).filter((cmd) => ['show_window', 'focus_window'].includes(cmd));
        await act(async () => fakeTauri.emit('new_text', 'second'));
        await screen.findByDisplayValue('second');
        expect(actions()).toEqual(['show_window', 'focus_window', 'show_window', 'focus_window']);

        await act(async () => fakeTauri.emit('translate_hide_window_changed', true));
        await act(async () => fakeTauri.emit('new_text', 'third'));
        await screen.findByDisplayValue('third');
        expect(actions()).toHaveLength(4);
    });

    it('renders the source box and a card per default translate service', async () => {
        // The window detects the language of its (empty) text on open; keep that off the network.
        fakeTauri.store.set('translate_detect_engine', 'local');

        render(
            <NextUIProvider>
                <Translate />
            </NextUIProvider>
        );

        for (const title of ['DeepL', 'Bing', 'Lingva', 'Yandex', 'Google', 'ECDict(Online)']) {
            expect(await screen.findByText(title)).toBeInTheDocument();
        }
        const boxes = screen.getAllByRole('textbox');
        expect(boxes.filter((box) => !box.hasAttribute('readonly'))).toHaveLength(1);
        expect(boxes.filter((box) => box.hasAttribute('readonly'))).toHaveLength(6);
        expect(fakeTauri.unhandled).toEqual([]);
    });

    it('uses Google alone in test mode, whatever services are set', async () => {
        fakeTauri.command('test_mode', () => true);
        fakeTauri.store.set('translate_service_list', ['deepl', 'bing']);
        fakeTauri.store.set('translate_detect_engine', 'local');

        render(
            <NextUIProvider>
                <Translate />
            </NextUIProvider>
        );

        expect(await screen.findByText('Google')).toBeInTheDocument();
        expect(screen.queryByText('DeepL')).not.toBeInTheDocument();
        expect(screen.queryByText('Bing')).not.toBeInTheDocument();
        expect(fakeTauri.store.get('translate_service_list')).toEqual(['deepl', 'bing']);
        expect(fakeTauri.unhandled).toEqual([]);
    });

    it('preserves the last position if the display disappears during a move', async () => {
        fakeTauri.store.set('translate_window_position', 'pre_state');
        fakeTauri.store.set('translate_window_position_x', 500);
        fakeTauri.store.set('translate_service_list', []);
        fakeTauri.command('get_text', () => 'visible');
        vi.mocked(currentMonitor).mockResolvedValueOnce(null);
        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );
        await screen.findByDisplayValue('visible');
        fakeTauri.emit('tauri://move', null);
        await vi.waitFor(() => expect(currentMonitor).toHaveBeenCalled());
        expect(fakeTauri.store.get('translate_window_position_x')).toBe(500);
    });

    it('does not save the window size or position in test mode', async () => {
        fakeTauri.command('test_mode', () => true);
        fakeTauri.store.set('translate_remember_window_size', true);
        fakeTauri.store.set('translate_window_position', 'pre_state');
        fakeTauri.store.set('translate_detect_engine', 'local');
        render(
            <NextUIProvider>
                <Translate />
            </NextUIProvider>
        );
        await screen.findByText('Google');

        fakeTauri.emit('tauri://resize', null);
        fakeTauri.emit('tauri://move', null);
        // Both are saved 100 ms after the event.
        await new Promise((done) => setTimeout(done, 300));

        expect(fakeTauri.store.has('translate_window_width')).toBe(false);
        expect(fakeTauri.store.has('translate_window_position_x')).toBe(false);
    });

    it('saves the size in logical pixels, rounded, by the scale of the window', async () => {
        fakeTauri.store.set('translate_remember_window_size', true);
        fakeTauri.store.set('translate_detect_engine', 'local');
        // 350 x 528 logical pixels at 125%: Windows rounds 437.5 up
        fakeTauri.window = { size: { width: 438, height: 660 }, scaleFactor: 1.25 };
        render(
            <NextUIProvider>
                <Translate />
            </NextUIProvider>
        );
        await screen.findByText('Google');

        fakeTauri.emit('tauri://resize', null);

        await vi.waitFor(() => expect(fakeTauri.store.get('translate_window_width')).toBe(350));
        expect(fakeTauri.store.get('translate_window_height')).toBe(528);
    });

    it('asks for the size of what it shows when the size is not remembered', async () => {
        fakeTauri.store.set('translate_detect_engine', 'local');
        // jsdom lays nothing out and has no screen: the content is 500 px tall, 35 px below the top of the
        // window.
        const observed: { target: Element; changed: () => void }[] = [];
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(private changed: () => void) {}
                observe(target: Element) {
                    observed.push({ target, changed: this.changed });
                }
                unobserve() {}
                disconnect() {}
            }
        );
        vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
            return this.tagName === 'TEXTAREA' ? 24 : 500;
        });
        vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
            return this.tagName === 'TEXTAREA' ? 24 : 0;
        });
        vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
            return this.className.includes('h-full overflow-y-auto') ? 35 : 0;
        });
        vi.stubGlobal('screen', { availWidth: 1920, availHeight: 1080 });
        // The least width, so that the window has no reason to change it.
        vi.stubGlobal('innerWidth', 420);
        try {
            render(
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            );
            await screen.findByText('Google');

            const content = observed.find(({ target }) => target.parentElement?.className.includes('overflow-y-auto'));
            content!.changed();

            await vi.waitFor(() =>
                expect(fakeTauri.calls.find((call) => call.cmd === 'fit_translate_window')?.args).toEqual({
                    width: 420,
                    // 35 px above the content, its 500 px, and a pixel to spare
                    height: 536,
                    glide: true,
                })
            );
        } finally {
            vi.unstubAllGlobals();
            vi.restoreAllMocks();
        }
    });

    it('keeps the size it has when the size is remembered', async () => {
        fakeTauri.store.set('translate_remember_window_size', true);
        fakeTauri.store.set('translate_detect_engine', 'local');
        fakeTauri.command('get_text', () => 'hello world');
        render(
            <NextUIProvider>
                <Translate />
            </NextUIProvider>
        );

        await screen.findByDisplayValue('hello world');

        expect(fakeTauri.calls.filter((call) => call.cmd === 'fit_translate_window')).toEqual([]);
    });

    it('opens from its progress indicator to the remembered size once there is nothing to wait for', async () => {
        fakeTauri.command('translate_window_waiting', () => true);
        fakeTauri.store.set('translate_remember_window_size', true);
        fakeTauri.store.set('translate_window_width', 598);
        fakeTauri.store.set('translate_window_height', 528);
        fakeTauri.store.set('translate_detect_engine', 'local');
        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );

        // No text came, so no translation is on its way.
        await vi.waitFor(() =>
            expect(fakeTauri.calls.find((call) => call.cmd === 'fit_translate_window')?.args).toEqual({
                width: 598,
                height: 528,
                glide: false,
            })
        );
    });

    it('waits as a progress indicator while the text is on its way', async () => {
        fakeTauri.command('translate_window_waiting', () => true);
        fakeTauri.command('test_mode', () => true);
        fakeTauri.command('get_text', () => 'hello world');
        fakeTauri.store.set('translate_remember_window_size', true);
        fakeTauri.store.set('translate_detect_engine', 'local');
        // The language of the text is never detected, so the text never gets to the card.
        fakeTauri.command('lang_detect', () => new Promise(() => {}));
        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );

        await screen.findByDisplayValue('hello world');
        await vi.waitFor(() =>
            expect(document.querySelector('img[src="logo/google.svg"].translate-progress-icon')).not.toBeNull()
        );
        expect(fakeTauri.calls.filter((call) => call.cmd === 'fit_translate_window')).toEqual([]);
    });

    it('shows text that arrives from Rust in the source box', async () => {
        fakeTauri.command('get_text', () => 'hello world');
        fakeTauri.command('lang_detect', () => 'en');
        fakeTauri.store.set('translate_detect_engine', 'local');

        render(
            <NextUIProvider>
                <Translate />
            </NextUIProvider>
        );

        expect(await screen.findByDisplayValue('hello world')).toBeInTheDocument();
    });

    it('says so beside the language when the web detection engine fails', async () => {
        fakeTauri.command('get_text', () => 'hello world');
        fakeTauri.command('test_mode', () => true);
        fakeTauri.store.set('translate_detect_engine', 'baidu');
        // The detection fails; then Google, the one card of test mode, translates
        httpMock.queue({ status: 500, data: {} }, { data: [[['你好世界', 'hello world']], null, 'en'] });

        render(
            <NextUIProvider>
                <Translate />
            </NextUIProvider>
        );

        expect(await screen.findByText('Detection failed (English)')).toBeInTheDocument();
    });

    it('shows a detected language as it is', async () => {
        fakeTauri.command('get_text', () => 'hello world');
        fakeTauri.command('test_mode', () => true);
        fakeTauri.store.set('translate_detect_engine', 'baidu');
        httpMock.queue({ data: { lan: 'en' } }, { data: [[['你好世界', 'hello world']], null, 'en'] });

        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );

        expect(await screen.findByText('English')).toBeInTheDocument();
        expect(screen.queryByText(/Detection failed/)).not.toBeInTheDocument();
    });

    it.each([
        { incremental: false, expected: 'second' },
        { incremental: true, expected: 'first second' },
    ])('sends the current selection on fast detection (incremental $incremental)', async ({ incremental, expected }) => {
        fakeTauri.command('test_mode', () => true);
        fakeTauri.command('get_text', () => 'first');
        fakeTauri.store.set('incremental_translate', incremental);
        httpMock.queue({ data: [[['一', 'first']], null, 'en'] }, { data: [[['二', expected]], null, 'en'] });
        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );

        await screen.findByText('一');
        fakeTauri.emit('new_text', 'second');
        await screen.findByText('二');

        expect(httpMock.calls.map((call) => call.options?.query)).toMatchObject([{ q: 'first' }, { q: expected }]);
        expect(fakeTauri.unhandled).toEqual([]);
    });

    it('ignores the initial text if a selection arrived while it was being fetched', async () => {
        fakeTauri.command('test_mode', () => true);
        let finish!: (text: string) => void;
        fakeTauri.command('get_text', () => new Promise<string>((resolve) => (finish = resolve)));
        httpMock.queue({ data: [[['二', 'second']], null, 'en'] });
        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );

        await vi.waitFor(() => expect(finish).toBeDefined());
        fakeTauri.emit('new_text', 'second');
        await screen.findByText('二');
        await act(async () => finish('first'));

        expect(screen.getByDisplayValue('second')).toBeInTheDocument();
        expect(httpMock.calls).toHaveLength(1);
        expect(fakeTauri.unhandled).toEqual([]);
    });

    it('uses changed incremental settings on the next selection without replaying the first', async () => {
        fakeTauri.command('test_mode', () => true);
        fakeTauri.command('get_text', () => 'first');
        httpMock.queue({ data: [[['一', 'first']], null, 'en'] }, { data: [[['二', 'first second']], null, 'en'] });
        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );

        await screen.findByText('一');
        await act(async () => fakeTauri.emit('incremental_translate_changed', true));
        await act(async () => fakeTauri.emit('new_text', 'second'));

        expect(httpMock.calls.map((call) => call.options?.query)).toMatchObject([{ q: 'first' }, { q: 'first second' }]);
        expect(fakeTauri.unhandled).toEqual([]);
    });

    it('waits for the current selection’s language when detections overlap', async () => {
        fakeTauri.command('test_mode', () => true);
        fakeTauri.command('get_text', () => 'first');
        const finish: Record<string, (language: string) => void> = {};
        fakeTauri.command('lang_detect', ({ text }) => new Promise<string>((resolve) => (finish[text] = resolve)));
        httpMock.queue({ data: [[['二', 'second']], null, 'en'] });
        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );

        await vi.waitFor(() => expect(finish.first).toBeDefined());
        fakeTauri.emit('new_text', 'second');
        await vi.waitFor(() => expect(finish.second).toBeDefined());
        await act(async () => finish.first('zh_cn'));
        expect(httpMock.calls).toHaveLength(0);
        await act(async () => finish.second('en'));
        expect(httpMock.calls[0].options?.query).toMatchObject({ q: 'second', tl: 'zh-CN' });
        expect(fakeTauri.unhandled).toEqual([]);
    });

    it('ignores OCR from an earlier screenshot after a selection arrives', async () => {
        await initEnv();
        fakeTauri.command('test_mode', () => true);
        fakeTauri.command('get_text', () => '[IMAGE_TRANSLATE]');
        fakeTauri.store.set('recognize_service_list', ['system']);
        fakeTauri.store.set('recognize_language', 'en');
        let finish!: (text: string) => void;
        fakeTauri.command('system_ocr', () => new Promise<string>((resolve) => (finish = resolve)));
        httpMock.queue({ data: [[['二', 'second']], null, 'en'] });
        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );

        await vi.waitFor(() => expect(finish).toBeDefined());
        fakeTauri.emit('new_text', 'second');
        await screen.findByText('二');
        await act(async () => finish('first'));
        expect(screen.getByDisplayValue('second')).toBeInTheDocument();
        expect(httpMock.calls).toHaveLength(1);
        expect(fakeTauri.unhandled).toEqual([]);
    });

    it('puts a translation in place of the selection when its replace button is pressed', async () => {
        fakeTauri.command('get_text', () => 'hello world');
        fakeTauri.command('test_mode', () => true);
        fakeTauri.store.set('translate_detect_engine', 'local');
        httpMock.queue({ data: [[['你好世界', 'hello world']], null, 'en'] });

        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );
        await screen.findByText('你好世界');

        fireEvent.click(screen.getByRole('button', { name: 'Replace the selection' }));

        await vi.waitFor(() =>
            expect(fakeTauri.calls.find((call) => call.cmd === 'translate_replace')?.args).toEqual({
                text: '你好世界',
            })
        );
    });

    // A tooltip that faded and scaled in let the text under it show through its own, and two that crossed on the way
    // from one button to the next jumbled both: the text flashed.
    it('shows the tooltips of its buttons at once, not faded or scaled in', async () => {
        fakeTauri.command('get_text', () => 'hello world');
        fakeTauri.command('test_mode', () => true);
        fakeTauri.store.set('translate_detect_engine', 'local');
        httpMock.queue({ data: [[['你好世界', 'hello world']], null, 'en'] });
        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );
        await screen.findByText('你好世界');

        // A card's button
        hover(screen.getByRole('button', { name: 'Replace the selection' }));
        const cardTip = await screen.findByRole('tooltip');
        expect(cardTip).toHaveTextContent('Replace the selection');
        expect(motionStyles(cardTip)).toEqual([]);

        // The last button of the source box, Translate. Its buttons have no names: the box is the one around the text
        // that can be edited.
        let sourceBox = screen.getAllByRole('textbox').find((box) => !box.hasAttribute('readonly'))!;
        while (within(sourceBox).queryAllByRole('button').length < 5) {
            sourceBox = sourceBox.parentElement!;
        }
        hover(within(sourceBox).getAllByRole('button').at(-1)!);
        await vi.waitFor(() => expect(screen.getByRole('tooltip')).toHaveTextContent(/^Translate$/));
        expect(motionStyles(screen.getByRole('tooltip'))).toEqual([]);
    });

    // A menu that faded and scaled in let the text under it show through its items.
    it('opens its language menus at once, not faded or scaled in', async () => {
        fakeTauri.store.set('translate_detect_engine', 'local');
        render(
            <Provider>
                <NextUIProvider>
                    <Translate />
                </NextUIProvider>
            </Provider>
        );

        fireEvent.click(await screen.findByRole('button', { name: 'Simplified Chinese' }));

        const menu = await screen.findByRole('menu');
        expect(within(menu).getByText('English')).toBeInTheDocument();
        expect(motionStyles(menu)).toEqual([]);
    });
});
