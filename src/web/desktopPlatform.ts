export const desktopLocations = [
  { id: 'windows', name: 'Windows', path: '%APPDATA%\\OpenSCP\\settings.sqlite' },
  { id: 'linux', name: 'Linux', path: '~/.config/OpenSCP/settings.sqlite' },
  { id: 'macos', name: 'macOS', path: '~/Library/Application Support/OpenSCP/settings.sqlite' },
] as const;

interface BrowserPlatform {
  userAgentData?: { platform?: string; mobile?: boolean };
  platform?: string;
  userAgent?: string;
  maxTouchPoints?: number;
}

// These values select instructions only. They never grant access to a file or reveal its path.
export const desktopPlatform = (
  browser: BrowserPlatform,
): (typeof desktopLocations)[number]['id'] | '' => {
  const hint = browser.userAgentData;
  const system = hint?.platform || browser.platform || '';
  if (
    hint?.mobile ||
    /Android|iPhone|iPad|iPod|CrOS|Chrome OS|Chromium OS/iu.test(
      system + ' ' + (browser.userAgent ?? ''),
    ) ||
    (/^Mac/iu.test(system) && (browser.maxTouchPoints ?? 0) > 1)
  )
    return '';
  if (/^Win/iu.test(system)) return 'windows';
  if (/^(?:Mac|Darwin)/iu.test(system)) return 'macos';
  if (/^Linux/iu.test(system)) return 'linux';
  return '';
};
