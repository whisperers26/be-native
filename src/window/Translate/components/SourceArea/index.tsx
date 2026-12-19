import { Button, Card, CardBody, CardFooter, ButtonGroup, Chip, Tooltip, Spacer } from '@nextui-org/react';
import { BaseDirectory, readTextFile } from '@tauri-apps/api/fs';
import React, { useEffect, useRef, useState } from 'react';
import { writeText } from '@tauri-apps/api/clipboard';
import { HiOutlineVolumeUp } from 'react-icons/hi';
import { appWindow } from '@tauri-apps/api/window';
import toast, { Toaster } from 'react-hot-toast';
import { listen } from '@tauri-apps/api/event';
import { MdContentCopy } from 'react-icons/md';
import { MdSmartButton } from 'react-icons/md';
import { useTranslation } from 'react-i18next';
import { HiTranslate } from 'react-icons/hi';
import { LuDelete } from 'react-icons/lu';
import { invoke } from '@tauri-apps/api';
import { atom, useAtom, useAtomValue, useSetAtom } from 'jotai';
import { getServiceName, getServiceSouceType, ServiceSourceType } from '../../../../utils/service_instance';
import { useConfig, useSyncAtom, useVoice, useToastStyle } from '../../../../hooks';
import { invoke_plugin } from '../../../../utils/invoke_plugin';
import * as recognizeServices from '../../../../services/recognize';
import * as builtinTtsServices from '../../../../services/tts';
import { mergeLines } from '../../../../utils/merge_lines';
import { detectLanguage as detect } from '../../../../utils/lang_detect';
import { store } from '../../../../utils/store';
import { focusWindow, showWindow } from '../../../../utils/window';
import { sourceBusyAtom, windowShowingAtom } from '../../progress';
import { info } from 'tauri-plugin-log-api';
import { debug } from 'tauri-plugin-log-api';
import type { MutableRefObject } from 'react';
import type { PluginInfo, PluginList, RecognizeService, ServiceConfigMap, TtsService } from '../../../../types/service';

export const sourceTextAtom = atom('');
export const detectLanguageAtom = atom('');
// The height the box around the text is kept to, in a window that fits itself to its content: null shows all the text.
export const sourceHeightAtom = atom<number | null>(null);

let timer = null;

interface SourceAreaProps {
    pluginList: PluginList;
    serviceInstanceConfigMap: ServiceConfigMap;
}

// The registries are looked up by a name known only at run time.
type RecognizeServices = Record<string, RecognizeService>;
type TtsServices = Record<string, TtsService>;

export default function SourceArea(props: SourceAreaProps) {
    const { pluginList, serviceInstanceConfigMap } = props;
    const [appFontSize] = useConfig('app_font_size', 16);
    const [sourceText, setSourceText, syncSourceText] = useSyncAtom(sourceTextAtom);
    const [detectLanguage, setDetectLanguage] = useAtom(detectLanguageAtom);
    // The web detection engine failed, and the detected language is the fallback
    const [detectFailed, setDetectFailed] = useState(false);
    const sourceHeight = useAtomValue(sourceHeightAtom);
    const setSourceBusy = useSetAtom(sourceBusyAtom);
    const setWindowShowing = useSetAtom(windowShowingAtom);
    const [incrementalTranslate] = useConfig('incremental_translate', false);
    const [dynamicTranslate] = useConfig('dynamic_translate', false);
    const [mergeWrappedLines] = useConfig('translate_merge_lines', true);
    const [recognizeLanguage] = useConfig('recognize_language', 'auto');
    const [recognizeServiceList] = useConfig('recognize_service_list', ['rapidocr', 'system', 'tesseract']);
    const [ttsServiceList] = useConfig('tts_service_list', ['google_tts']);
    const [hideWindow] = useConfig('translate_hide_window', false);
    const [hideSource] = useConfig('hide_source', false);
    const [rememberWindowSize] = useConfig('translate_remember_window_size', false);
    const [ttsPluginInfo, setTtsPluginInfo] = useState<PluginInfo>();
    const [windowType, setWindowType] = useState('[SELECTION_TRANSLATE]');
    const toastStyle = useToastStyle();
    const { t } = useTranslation();
    // The textarea is always rendered, so the ref is set before any effect or handler runs.
    const textAreaRef = useRef<HTMLTextAreaElement>() as MutableRefObject<HTMLTextAreaElement>;
    const speak = useVoice();
    const latestRequest = useRef(0);

    // handleNewText and handleSpeak run after the settings have been read, so they take values from useConfig (null
    // until then) with `!`. handleSpeak takes ttsPluginInfo the same way, but it never arrives for an uninstalled
    // plugin (known-issues.md).
    const handleNewText = async (text: string) => {
        const request = ++latestRequest.current;
        const current = () => request === latestRequest.current;
        const submit = (value: string) => {
            void detectAndSync(value, request).finally(() => {
                if (current()) setSourceBusy(null);
            });
        };
        text = text.trim();
        // Busy until the text is ready for the cards, or it is clear that none is coming.
        setSourceBusy(text === '[IMAGE_TRANSLATE]' ? 'image' : 'text');
        if (hideWindow) {
            appWindow.hide();
        } else {
            showWindow();
            focusWindow();
            setWindowShowing(true);
        }
        // 清空检测语言
        setDetectLanguage('');
        if (text === '[INPUT_TRANSLATE]') {
            setWindowType('[INPUT_TRANSLATE]');
            showWindow();
            focusWindow();
            setWindowShowing(true);
            // @ts-expect-error known bug (known-issues.md): the setter ignores the second argument
            setSourceText('', true);
            setSourceBusy(null);
        } else if (text === '[IMAGE_TRANSLATE]') {
            setWindowType('[IMAGE_TRANSLATE]');
            const base64 = await invoke<string>('get_base64');
            if (!current()) return;
            const serviceInstanceKey = recognizeServiceList![0];
            if (getServiceSouceType(serviceInstanceKey) === ServiceSourceType.PLUGIN) {
                if (recognizeLanguage! in pluginList['recognize'][getServiceName(serviceInstanceKey)].language) {
                    const pluginConfig = serviceInstanceConfigMap[serviceInstanceKey];

                    let [func, utils] = await invoke_plugin('recognize', getServiceName(serviceInstanceKey));
                    if (!current()) return;
                    func(
                        base64,
                        pluginList['recognize'][getServiceName(serviceInstanceKey)].language[recognizeLanguage!],
                        {
                            config: pluginConfig,
                            utils,
                        }
                    ).then(
                        (v: any) => {
                            if (!current()) return;
                            let newText = v.trim();
                            if (mergeWrappedLines) {
                                newText = mergeLines(v);
                            } else {
                                newText = v.trim();
                            }
                            if (incrementalTranslate) {
                                setSourceText((old) => {
                                    return old + ' ' + newText;
                                });
                            } else {
                                setSourceText(newText);
                            }
                            submit(newText);
                        },
                        (e: any) => {
                            if (!current()) return;
                            setSourceText(e.toString());
                            setSourceBusy(null);
                        }
                    );
                } else {
                    setSourceText('Language not supported');
                    setSourceBusy(null);
                }
            } else {
                if (
                    recognizeLanguage! in
                    (recognizeServices as RecognizeServices)[getServiceName(serviceInstanceKey)].Language
                ) {
                    const instanceConfig = serviceInstanceConfigMap[serviceInstanceKey];
                    // Only the system service can resolve to undefined, and only on an OS the app does not run on.
                    (recognizeServices as RecognizeServices)[getServiceName(serviceInstanceKey)]
                        .recognize(
                            base64,
                            (recognizeServices as RecognizeServices)[getServiceName(serviceInstanceKey)].Language[
                                recognizeLanguage!
                            ],
                            {
                                config: instanceConfig,
                            }
                        )
                        .then(
                            (v) => {
                                if (!current()) return;
                                let newText = v!.trim();
                                if (mergeWrappedLines) {
                                    newText = mergeLines(v!);
                                } else {
                                    newText = v!.trim();
                                }
                                if (incrementalTranslate) {
                                    setSourceText((old) => {
                                        return old + ' ' + newText;
                                    });
                                } else {
                                    setSourceText(newText);
                                }
                                submit(newText);
                            },
                            (e) => {
                                if (!current()) return;
                                setSourceText(e.toString());
                                setSourceBusy(null);
                            }
                        );
                } else {
                    setSourceText('Language not supported');
                    setSourceBusy(null);
                }
            }
        } else {
            setWindowType('[SELECTION_TRANSLATE]');
            let newText = text.trim();
            if (mergeWrappedLines) {
                newText = mergeLines(text);
            } else {
                newText = text.trim();
            }
            if (incrementalTranslate) {
                setSourceText((old) => {
                    return old + ' ' + newText;
                });
            } else {
                setSourceText(newText);
            }
            submit(newText);
        }
    };

    const keyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            void detectAndSync(sourceText);
        }
        if (event.key === 'Escape') {
            appWindow.close();
        }
    };

    const handleSpeak = async () => {
        const instanceKey = ttsServiceList![0];
        let detected = detectLanguage;
        if (detected === '') {
            const request = latestRequest.current;
            const detection = await detect(sourceText);
            if (request !== latestRequest.current) return;
            detected = detection.language;
            setDetectFailed(detection.failed);
            setDetectLanguage(detected);
        }
        if (getServiceSouceType(instanceKey) === ServiceSourceType.PLUGIN) {
            if (!(detected in ttsPluginInfo!.language)) {
                throw new Error('Language not supported');
            }
            const pluginConfig = serviceInstanceConfigMap[instanceKey];
            let [func, utils] = await invoke_plugin('tts', getServiceName(instanceKey));
            let data = await func(sourceText, ttsPluginInfo!.language[detected], {
                config: pluginConfig,
                utils,
            });
            speak(data);
        } else {
            if (!(detected in (builtinTtsServices as TtsServices)[getServiceName(instanceKey)].Language)) {
                throw new Error('Language not supported');
            }
            const instanceConfig = serviceInstanceConfigMap[instanceKey];
            let data = await (builtinTtsServices as TtsServices)[getServiceName(instanceKey)].tts(
                sourceText,
                (builtinTtsServices as TtsServices)[getServiceName(instanceKey)].Language[detected],
                {
                    config: instanceConfig,
                }
            );
            // @ts-expect-error known bug (known-issues.md): lingva TTS returns undefined after an HTTP error
            speak(data);
        }
    };

    // Keep one listener through settings changes. A setting must not replay the startup text.
    const onText = useRef(handleNewText);
    onText.current = handleNewText;
    const ready =
        mergeWrappedLines !== null &&
        incrementalTranslate !== null &&
        recognizeLanguage !== null &&
        recognizeServiceList !== null &&
        hideWindow !== null;
    useEffect(() => {
        if (!ready) return;
        let active = true;
        let receivedEvent = false;
        const unlisten = listen<string>('new_text', (event) => {
            if (!active) return;
            receivedEvent = true;
            focusWindow();
            void onText.current(event.payload);
        });
        // Subscribe before reading so an event during startup can supersede the pending read.
        void unlisten.then(async () => {
            if (!active || receivedEvent) return;
            const text = await invoke<string>('get_text');
            if (active && !receivedEvent) void onText.current(text);
        });
        return () => {
            active = false;
            latestRequest.current++;
            void unlisten.then((stop) => stop());
        };
    }, [ready]);

    useEffect(() => {
        if (ttsServiceList && getServiceSouceType(ttsServiceList[0]) === ServiceSourceType.PLUGIN) {
            readTextFile(`plugins/tts/${getServiceName(ttsServiceList[0])}/info.json`, {
                dir: BaseDirectory.AppConfig,
            }).then((infoStr) => {
                setTtsPluginInfo(JSON.parse(infoStr));
            });
        }
    }, [ttsServiceList]);

    useEffect(() => {
        const fit = () => {
            textAreaRef.current.style.height = '50px';
            textAreaRef.current.style.height = textAreaRef.current.scrollHeight + 'px';
        };
        fit();
        // The text wraps differently when the box gets another width, with the window or while the window's
        // content is laid out unseen.
        let width = textAreaRef.current.offsetWidth;
        const observer = new ResizeObserver(() => {
            if (textAreaRef.current !== null && textAreaRef.current.offsetWidth !== width) {
                width = textAreaRef.current.offsetWidth;
                fit();
            }
        });
        observer.observe(textAreaRef.current);
        return () => observer.disconnect();
    }, [sourceText]);

    const detectAndSync = async (text: string, request = latestRequest.current) => {
        const detection = await detect(text);
        if (request !== latestRequest.current) return;
        setDetectFailed(detection.failed);
        setDetectLanguage(detection.language);
        syncSourceText();
    };

    let sourceTextChangeTimer: ReturnType<typeof setTimeout> | null = null;
    const changeSourceText = async (text: string) => {
        const request = latestRequest.current;
        setDetectLanguage('');
        await setSourceText(text);
        if (dynamicTranslate) {
            if (sourceTextChangeTimer) {
                clearTimeout(sourceTextChangeTimer);
            }
            sourceTextChangeTimer = setTimeout(() => {
                if (request === latestRequest.current) void detectAndSync(text, request);
            }, 1000);
        }
    }

    const transformVarName = function (str: string) {
        let str2 = str;

        // snake_case to SNAKE_CASE
        if (/_[a-z]/.test(str2)) {
            str2 = str2.split('_').map(it => it.toLocaleUpperCase()).join('_');
        }
        if (str2 !== str) {
            return str2;
        }

        // SNAKE_CASE to kebab-case
        if (/^[A-Z]+(_[A-Z]+)*$/.test(str2)) {
            str2 = str2.split('_').map(it => it.toLocaleLowerCase()).join('-');
        }
        if (str2 !== str) {
            return str2;
        }

        // kebab-case to dot.notation
        if (/-/.test(str2)) {
            str2 = str2.split('-').map(it => it.toLocaleLowerCase()).join('.');
        }
        if (str2 !== str) {
            return str2;
        }

        // dot.notation to space separated
        if (/\.[a-z]/.test(str2)) {
            str2 = str2.replaceAll(/(\.)([a-z])/g, (_, _2, it) => ' ' + it);
        }
        if (str2 !== str) {
            return str2;
        }

        // space separated to Title Case
        if (/\s[a-z]/.test(str2)) {
            str2 = str2.replaceAll(/\s([a-z])/g, (_, it) => ' ' + it.toLocaleUpperCase());
            str2 = str2.substring(0, 1).toLocaleUpperCase() + str2.substring(1);
        }
        if (str2 !== str) {
            return str2;
        }

        // Title Case to CamelCase
        if (/\s[A-Z]/.test(str2)) {
            str2 = str2.replaceAll(/\s([A-Z])/g, (_, it) => it);
            str2 = str2.substring(0, 1).toLocaleLowerCase() + str2.substring(1);
        }
        if (str2 !== str) {
            return str2;
        }

        // CamelCase to PascalCase
        if (/^[a-z]+[A-Z]+/.test(str2)) {
            str2 = str2.substring(0, 1).toLocaleUpperCase() + str2.substring(1);
        }
        if (str2 !== str) {
            return str2;
        }

        // PascalCase to snake_case
        if (/[^\s][A-Z]/.test(str2)) {
            str2 = str2.replaceAll(/[A-Z]/g, (it, offset) => {
                return (offset == 0 ? '' : '_') + it.toLocaleLowerCase();
            });
        }

        return str2;
    }
    useEffect(() => {
        textAreaRef.current.addEventListener("keydown", async (event) => {
            if (event.altKey && event.shiftKey && event.code === 'KeyU') {
                const originText = textAreaRef.current.value;
                const selectionStart = textAreaRef.current.selectionStart;
                const selectionEnd = textAreaRef.current.selectionEnd;
                const selectionText = originText.substring(selectionStart, selectionEnd);

                const convertedText = transformVarName(selectionText);
                const targetText = originText.substring(0, selectionStart) + convertedText + originText.substring(selectionEnd);

                await changeSourceText(targetText);
                textAreaRef.current.selectionStart = selectionStart;
                textAreaRef.current.selectionEnd = selectionStart + convertedText.length;
            }
        });
    }, [textAreaRef]);


    // className is false or null while the source is shown; React leaves it out (and warns about false in development).
    return (
        <div className={(hideSource && windowType !== '[INPUT_TRANSLATE]' && 'hidden') as string}>
            <Card
                shadow='none'
                className='bg-content1 rounded-[10px] mt-[1px] pb-0'
            >
                <Toaster />
                {/* A window that fits itself to its content says how much of the text to show; one of a fixed size keeps room for the results. */}
                <CardBody
                    className={`bg-content1 p-[12px] pb-0 overflow-y-auto ${rememberWindowSize === false ? '' : 'max-h-[40vh]'}`}
                    style={rememberWindowSize === false && sourceHeight !== null ? { maxHeight: sourceHeight } : undefined}
                >
                    <textarea
                        autoFocus
                        ref={textAreaRef}
                        className={`text-[${appFontSize}px] bg-content1 h-full resize-none outline-none`}
                        value={sourceText}
                        onKeyDown={keyDown}
                        onChange={(e) => {
                            const v = e.target.value;
                            changeSourceText(v);
                        }}
                    />
                </CardBody>

                <CardFooter className='bg-content1 rounded-none rounded-b-[10px] flex justify-between px-[12px] p-[5px]'>
                    <div className='flex justify-start'>
                        <ButtonGroup className='mr-[5px]'>
                            <Tooltip
                                content={t('translate.speak')}
                                disableAnimation
                            >
                                <Button
                                    isIconOnly
                                    variant='light'
                                    size='sm'
                                    onPress={() => {
                                        handleSpeak().catch((e) => {
                                            toast.error(e.toString(), { style: toastStyle });
                                        });
                                    }}
                                >
                                    <HiOutlineVolumeUp className='text-[16px]' />
                                </Button>
                            </Tooltip>
                            <Tooltip
                                content={t('translate.copy')}
                                disableAnimation
                            >
                                <Button
                                    isIconOnly
                                    variant='light'
                                    size='sm'
                                    onPress={() => {
                                        writeText(sourceText);
                                    }}
                                >
                                    <MdContentCopy className='text-[16px]' />
                                </Button>
                            </Tooltip>
                            <Tooltip
                                content={t('translate.delete_newline')}
                                disableAnimation
                            >
                                <Button
                                    isIconOnly
                                    variant='light'
                                    size='sm'
                                    onPress={() => {
                                        const newText = mergeLines(sourceText);
                                        setSourceText(newText);
                                        void detectAndSync(newText);
                                    }}
                                >
                                    <MdSmartButton className='text-[16px]' />
                                </Button>
                            </Tooltip>
                            <Tooltip
                                content={t('common.clear')}
                                disableAnimation
                            >
                                <Button
                                    variant='light'
                                    size='sm'
                                    isIconOnly
                                    isDisabled={sourceText === ''}
                                    onPress={() => {
                                        setSourceText('');
                                    }}
                                >
                                    <LuDelete className='text-[16px]' />
                                </Button>
                            </Tooltip>
                        </ButtonGroup>
                        {detectLanguage !== '' && (
                            <Chip
                                size='sm'
                                color={detectFailed ? 'warning' : 'secondary'}
                                variant='dot'
                                className='my-auto'
                            >
                                {detectFailed
                                    ? t('translate.detect_failed', { language: t(`languages.${detectLanguage}`) })
                                    : t(`languages.${detectLanguage}`)}
                            </Chip>
                        )}
                    </div>
                    <Tooltip
                        content={t('translate.translate')}
                        disableAnimation
                    >
                        <Button
                            size='sm'
                            color='primary'
                            variant='light'
                            isIconOnly
                            className='text-[14px] font-bold'
                            startContent={<HiTranslate className='text-[16px]' />}
                            onPress={() => {
                                void detectAndSync(sourceText);
                            }}
                        />
                    </Tooltip>
                </CardFooter>
            </Card>
            <Spacer y={2} />
        </div>
    );
}
