const pathBase =
  typeof document === 'undefined'
    ? ''
    : (document.querySelector<HTMLMetaElement>('meta[name="openscp-path-base"]')?.content ?? '');

export const webPath = (path: string) => pathBase + path;
