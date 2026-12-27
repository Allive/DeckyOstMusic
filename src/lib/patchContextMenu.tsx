/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  afterPatch,
  fakeRenderComponent,
  findInReactTree,
  findModuleByExport,
  findVar,
  MenuItem,
  Navigation,
  Patch
} from '@decky/ui'
import useTranslations from '../hooks/useTranslations'

function ChangeMusicButton({ appId }: { appId: number }) {
  const t = useTranslations()
  return (
    <MenuItem
      key="game-theme-music-change-music"
      onSelected={() => {
        Navigation.Navigate(`/gamethememusic/${appId}`)
      }}
    >
      {t('changeThemeMusic')}...
    </MenuItem>
  )
}

/**
 * Resolves the game's appid from the context-menu component.
 * The component instance (via `this` in the render patch) carries it as
 * `props.overview.appid`. Older Steam clients also exposed it on the owner
 * fiber as `_owner.pendingProps.overview.appid`; newer clients (Oct 2025+)
 * instead carry it as `app.appid` somewhere in the `props.children` tree.
 */
const getAppId = (component: any, instance?: any): number | undefined => {
  const legacy =
    instance?.props?.overview?.appid ??
    component?._owner?.pendingProps?.overview?.appid
  if (typeof legacy === 'number') return legacy

  const foundApp = findInReactTree(
    component?.props?.children,
    (x: any) => typeof x?.app?.appid === 'number'
  )
  return foundApp?.app?.appid
}

// Always add before "Properties..."
const spliceChangeMusic = (children: any[], appid: number) => {
  // Remove a previously injected entry so repeated calls stay idempotent.
  const existingIdx = children.findIndex(
    (x: any) => x?.key === 'game-theme-music-change-music'
  )
  if (existingIdx !== -1) children.splice(existingIdx, 1)

  const propertiesMenuItemIdx = children.findIndex((item) =>
    findInReactTree(
      item,
      (x) => x?.onSelected && x.onSelected.toString().includes('AppProperties')
    )
  )
  // Submenus (e.g. "Manage") have no "Properties...", so leave them alone.
  if (propertiesMenuItemIdx === -1) return

  children.splice(
    propertiesMenuItemIdx,
    0,
    <ChangeMusicButton key="game-theme-music-change-music" appId={appid} />
  )
}

/**
 * Patches the game context menu.
 * @param LibraryContextMenu The game context menu.
 * @returns A patch to remove when the plugin dismounts.
 */
const contextMenuPatch = (LibraryContextMenu: any) => {
  const patches: {
    outer?: Patch
    inner?: Patch
    unpatch: () => void
  } = {
    unpatch: () => {
      return null
    }
  }
  if (typeof LibraryContextMenu?.prototype?.render !== 'function') {
    console.warn(
      '[GameThemeMusic] Game context menu component was not found; skipping context menu patch.'
    )
    return patches
  }
  patches.outer = afterPatch(
    LibraryContextMenu.prototype,
    'render',
    function (this: any, _: Record<string, unknown>[], component: any) {
      const appid = getAppId(component, this)
      // If we can't resolve the appid, leave the menu untouched rather than
      // throwing — a throw here surfaces as a Decky error overlay.
      if (typeof appid !== 'number') {
        return component
      }

      // Insert on every outer render so new Steam clients (where the returned
      // wrapper is a function component without a class shouldComponentUpdate)
      // still get the item on first open.
      if (Array.isArray(component?.props?.children)) {
        spliceChangeMusic(component.props.children, appid)
      }

      // Older clients render a class wrapper whose shouldComponentUpdate fires
      // on app overview refreshes without re-running this outer render. Patch
      // it too when it exists.
      if (
        !patches.inner &&
        typeof component?.type?.prototype?.shouldComponentUpdate === 'function'
      ) {
        patches.inner = afterPatch(
          component.type.prototype,
          'shouldComponentUpdate',
          ([nextProps]: any, shouldUpdate: any) => {
            try {
              const gtmIdx = nextProps.children.findIndex(
                (x: any) => x?.key === 'game-theme-music-change-music'
              )
              if (gtmIdx != -1) nextProps.children.splice(gtmIdx, 1)
              // eslint-disable-next-line @typescript-eslint/no-unused-vars
            } catch (e) {
              return component
            }

            if (shouldUpdate === true) {
              let updatedAppid: number = appid
              // find the first menu component that has the correct appid assigned to _owner
              const parentOverview = nextProps.children.find(
                (x: any) =>
                  x?._owner?.pendingProps?.overview?.appid &&
                  x._owner.pendingProps.overview.appid !== appid
              )
              // if found then use that appid
              if (parentOverview) {
                updatedAppid = parentOverview._owner.pendingProps.overview.appid
              }
              spliceChangeMusic(nextProps.children, updatedAppid)
            }

            return shouldUpdate
          }
        )
      }

      return component
    }
  )
  patches.unpatch = () => {
    patches.outer?.unpatch()
    patches.inner?.unpatch()
  }
  return patches
}

/**
 * Safely stringifies a webpack module export and checks for a substring.
 * Steam's bundle contains exports (e.g. arrays holding Symbols) whose
 * `.toString()` throws "Cannot convert a Symbol value to a string". An
 * unguarded throw aborts the whole module scan and the plugin fails to load,
 * so every stringify is wrapped in try/catch and skipped on failure.
 */
const exportIncludes = (e: any, needle: string): boolean => {
  try {
    return typeof e?.toString === 'function' && e.toString().includes(needle)
  } catch {
    return false
  }
}

/**
 * Checks whether a module-scoped variable is the game context menu class.
 * The method names are preserved across Steam client builds while the class
 * itself is minified and no longer exported.
 */
const isLibraryContextMenuClass = (variable: any): boolean =>
  typeof variable === 'function' &&
  typeof variable.prototype?.render === 'function' &&
  typeof variable.prototype?.AddToNewCollection === 'function' &&
  typeof variable.prototype?.AddToFavorites === 'function' &&
  typeof variable.prototype?.BuildManageSubmenu === 'function'

const resolveLibraryContextMenu = (): any => {
  // Current Steam clients bundle the UI as ES modules and keep the context
  // menu class as a module-scoped variable. Newer Decky @decky/ui exposes
  // `findVar` to look up those variables in resolved module scopes.
  if (typeof findVar === 'function') {
    const found = findVar((variable) => isLibraryContextMenuClass(variable))
    if (typeof found === 'function') return found
  }

  // Older Steam clients exported the class from a webpack module. Keep this
  // as a fallback for older Decky Loader versions without `findVar`.
  try {
    const module = findModuleByExport((e) =>
      exportIncludes(e, '().LibraryContextMenu')
    )
    if (!module || typeof module !== 'object') return undefined

    const component = Object.values(module).find((sibling) =>
      exportIncludes(sibling, 'navigator:')
    )
    if (typeof component !== 'function') return undefined

    return fakeRenderComponent(component)?.type
  } catch {
    return undefined
  }
}

/**
 * Game context menu component. May be undefined if Steam changed its
 * internals; contextMenuPatch handles that case without crashing the plugin.
 */
export const LibraryContextMenu = resolveLibraryContextMenu()

export default contextMenuPatch
