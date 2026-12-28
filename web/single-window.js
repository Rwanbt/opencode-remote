// Rune keeps one tab list per browser tab and counts the previous one as open for 15 seconds, as
// the Android process dies without `pagehide`. A quick relaunch then forked the list into a side
// window: tabs closed there came back on the next launch. The shell has a single WebView.
export function forgetLiveWindows(storage) {
  const stale = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key.startsWith("opencode.tabs.live.")) stale.push(key);
  }
  for (const key of stale) storage.removeItem(key);
}

if (globalThis.RuneNotify) forgetLiveWindows(globalThis.localStorage);
