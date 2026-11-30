// '/' means the home page only; every other route also covers its sub-paths.
export const onRoute = (pathname, route) => (route === '/' ? pathname === '/' : pathname.startsWith(route))
