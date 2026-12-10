import { useCallback, useEffect, useState } from 'react';

export type AppRoute =
  | { page: 'drafts' }
  | { page: 'draft-review'; draftId: string }
  | { page: 'operations' }
  | { page: 'operation-detail'; operationId: string }
  | { page: 'login' };

export function parseRoute(pathname: string): AppRoute {
  const clean = pathname.replace(/\/+$/, '') || '/';

  if (clean === '/login') {
    return { page: 'login' };
  }

  const draftMatch = /^\/drafts\/([^/]+)$/.exec(clean);
  if (draftMatch?.[1]) {
    return { page: 'draft-review', draftId: decodeURIComponent(draftMatch[1]) };
  }

  if (clean === '/operations') {
    return { page: 'operations' };
  }

  const opMatch = /^\/operations\/([^/]+)$/.exec(clean);
  if (opMatch?.[1]) {
    return { page: 'operation-detail', operationId: decodeURIComponent(opMatch[1]) };
  }

  return { page: 'drafts' };
}

export function useAppRouter(): {
  route: AppRoute;
  navigate: (to: string, options?: { replace?: boolean }) => void;
} {
  const [route, setRoute] = useState<AppRoute>(() => parseRoute(window.location.pathname));

  useEffect(() => {
    const onPopState = () => {
      setRoute(parseRoute(window.location.pathname));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback((to: string, options?: { replace?: boolean }) => {
    if (options?.replace) {
      window.history.replaceState({}, '', to);
    } else {
      window.history.pushState({}, '', to);
    }
    setRoute(parseRoute(new URL(to, window.location.origin).pathname));
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, []);

  return { route, navigate };
}
