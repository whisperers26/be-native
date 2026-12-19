import { atom, useAtom, useStore } from 'jotai';
import type { PrimitiveAtom } from 'jotai';
import { useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';

export const useSyncAtom = <T>(
    sharedAtom: PrimitiveAtom<T>
): [Awaited<T>, Dispatch<SetStateAction<Awaited<T>>>, () => void] => {
    const [atomValue, setAtomValue] = useAtom(sharedAtom);
    const store = useStore();
    // Language detection can finish before React renders the edit. Read the draft directly at sync time.
    const [draft] = useState(() => atom(atomValue));
    const [localValue, setLocalValue] = useAtom(draft);

    const syncAtom = () => setAtomValue(store.get(draft));

    return [localValue, setLocalValue, syncAtom];
};
