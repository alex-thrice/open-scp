export const readPathBase = (value: string | undefined, defaultPathBase: string): string => {
  const path = value ?? defaultPathBase;
  if (path === '/') return '';
  if (
    !/^(?:\/[A-Za-z0-9._~-]+)+\/?$/u.test(path) ||
    path.split('/').some((segment) => segment === '.' || segment === '..')
  ) {
    throw new Error('Expected an absolute base path such as /web, or / for the root.');
  }
  return path.replace(/\/$/u, '');
};

export const stripPathBase = (pathname: string, pathBase: string): string | undefined => {
  if (pathBase && pathname === pathBase) return '/';
  if (pathname.startsWith(pathBase + '/')) return pathname.slice(pathBase.length);
  return undefined;
};

export const resolvePathUnderBase = (baseUrl: string | URL, path: string): URL => {
  const base = new URL(baseUrl);
  base.pathname = base.pathname.replace(/\/+$/u, '') + '/';
  return new URL('.' + path, base);
};
