/** True when the owner of this device asked it to save data: then nothing is loaded ahead, and no sights. */
export const savesData = (): boolean => (globalThis.navigator as { connection?: { saveData?: boolean } } | undefined)?.connection?.saveData === true;
