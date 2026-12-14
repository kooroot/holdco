import { createRootRoute, createRoute, createRouter, lazyRouteComponent, Outlet, type RouteComponent } from "@tanstack/react-router"
import { Shell } from "./Shell.tsx"
import type { Search } from "./nav.ts"
import { Home } from "./views/Home.tsx"
import { Progress } from "./views/Projects.tsx"

const root = createRootRoute({
  component: () => <Shell><Outlet /></Shell>,
  validateSearch: (s: Record<string, unknown>): Search => ({ ...(typeof s["ticket"] === "string" ? { ticket: s["ticket"] } : {}), ...(s["new"] === true || s["new"] === "true" ? { new: true } : {}), ...(s["chat"] === true || s["chat"] === "true" ? { chat: true } : {}) }),
})
const r = <const P extends string>(path: P, component: RouteComponent) => createRoute({ getParentRoute: () => root, path, component })
export const router = createRouter({
  routeTree: root.addChildren([
    r("/", Home),
    r("/progress", Progress),
    r("/inbox", lazyRouteComponent(() => import("./views/Inbox.tsx"), "Inbox")),
    r("/tickets", lazyRouteComponent(() => import("./views/Board.tsx"), "Board")),
    r("/audit", lazyRouteComponent(() => import("./views/Audit.tsx"), "Audit")),
    r("/quality", lazyRouteComponent(() => import("./views/Quality.tsx"), "Quality")),
    r("/releases", lazyRouteComponent(() => import("./views/Releases.tsx"), "Releases")),
    r("/spend", lazyRouteComponent(() => import("./views/Spend.tsx"), "Spend")),
    r("/org", lazyRouteComponent(() => import("./views/Org.tsx"), "Org")),
    r("/controls", lazyRouteComponent(() => import("./views/Controls.tsx"), "Controls")),
    r("/settings", lazyRouteComponent(() => import("./views/Settings.tsx"), "Settings")),
  ]),
  defaultPreload: "intent",
})
declare module "@tanstack/react-router" { interface Register { router: typeof router } }
