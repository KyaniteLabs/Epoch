// The part of @hermes/plugin-sdk that desktop/plugin.js touches. Nothing here reaches a host.
export const host = { onEvent: () => () => {}, navigate: () => {} }
export const ROUTES_AREA = 'routes'
export const SIDEBAR_NAV_AREA = 'nav'
export const KANBAN_CARD_AREAS = { badges: 'badges' }
