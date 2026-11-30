// Window events of the command palette. They live in their own module so the palette and the sidebar can share them
// without importing each other.

/** Opens the command palette. The sidebar's Search button sends it. */
export const OPEN_EVENT = 'qudes:palette'

/** Asks the sidebar to open one of its tools. `event.detail.id` names the tool. */
export const COMMAND_EVENT = 'qudes:command'
