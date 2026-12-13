export const windows = /Windows/i.test(globalThis.navigator?.userAgent || "");
export const shortcut = label => windows ? label.replace(/⌘\s*/g, "Ctrl+") : label;
export const primaryKey = event => windows ? event.ctrlKey : event.metaKey;
