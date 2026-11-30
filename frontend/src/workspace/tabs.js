// The other browser tabs of the app, for the sidebar and the Browser tabs dialog.
import { useEffect, useState } from 'react'
import { onTabsChange, otherTabs } from './workspace.js'

const PAGES = {
  '/': 'Home',
  '/schematic': 'Schematic',
  '/design': 'Design',
  '/design/builder': 'Component builder',
  '/gds4fab': 'GDS 4 Fab',
  '/simulate': 'Simulate',
  '/simulate/mesh': 'Simulate - Mesh',
  '/modules': 'Modules',
  '/results': 'Results',
  '/tracker': 'Simulation Tracker',
  '/hpc': 'HPC',
  '/tutorials': 'Tutorials',
  '/knowledge': 'Knowledge',
}

/** What a tab's page is called in the sidebar. */
export const pageName = (path) => PAGES[path] ?? PAGES[`/${(path || '').split('/')[1]}`] ?? path

/**
 * The other open browser tabs of the app, kept up to date.
 *
 * @returns {Array<{tab: string, ws: string, page: string, title: string}>} One entry per other tab.
 */
export function useOtherTabs() {
  const [tabs, setTabs] = useState(otherTabs)
  useEffect(() => onTabsChange(() => setTabs(otherTabs())), [])
  return tabs
}
