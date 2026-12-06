/**
 * Routes. Every view and entity has a URL: /s/:session/<view>?loop=&sel=call:c19
 */
import { Outlet, createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import { AuthGate } from './components/shell/AuthGate';
import { SessionsPage } from './views/SessionsPage';
import { SessionShell } from './components/shell/SessionShell';
import { StoryView } from './views/StoryView';
import { ContextView } from './views/ContextView';
import { MemoryView } from './views/MemoryView';
import { PendingView } from './views/PendingView';
import { CacheView } from './views/CacheView';
import { GatesView } from './views/GatesView';

export interface SessionSearch {
  loop?: string;
  sel?: string;
}

const rootRoute = createRootRoute({
  component: () => (
    <AuthGate>
      <Outlet />
    </AuthGate>
  ),
});

const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: '/', component: SessionsPage });

export const sessionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 's/$sessionId',
  validateSearch: (search: Record<string, unknown>): SessionSearch => ({
    ...(typeof search['loop'] === 'string' && search['loop'] ? { loop: search['loop'] } : {}),
    ...(typeof search['sel'] === 'string' && search['sel'] ? { sel: search['sel'] } : {}),
  }),
  component: SessionShell,
});

const storyRoute = createRoute({ getParentRoute: () => sessionRoute, path: '/', component: StoryView });
const timelineRoute = createRoute({ getParentRoute: () => sessionRoute, path: 'timeline', component: () => <PendingView name="Timeline" /> });
const contextRoute = createRoute({ getParentRoute: () => sessionRoute, path: 'context', component: ContextView });
const memoryRoute = createRoute({ getParentRoute: () => sessionRoute, path: 'memory', component: MemoryView });
const cacheRoute = createRoute({ getParentRoute: () => sessionRoute, path: 'cache', component: CacheView });
const gatesRoute = createRoute({ getParentRoute: () => sessionRoute, path: 'gates', component: GatesView });

const routeTree = rootRoute.addChildren([
  indexRoute,
  sessionRoute.addChildren([storyRoute, timelineRoute, contextRoute, memoryRoute, cacheRoute, gatesRoute]),
]);

export const router = createRouter({ routeTree, defaultPreload: false });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
