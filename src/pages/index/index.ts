import type { AuthMenu } from '@/api/types/login'
import { useToast } from '@wot-ui/ui/components/wd-toast'
import { ref } from 'vue'
import { useAccess } from '@/hooks/useAccess'
import { ONLY_PC_PAGE } from '@/router/config'
import { useTokenStore } from '@/store/token'
import { useUserStore } from '@/store/user'
import { isTabBarPage } from '@/tabbar/config'
import { parseUrl, setTabParams } from '@/utils/url'
import menuConfig from './menu.json'

/**
 * 工作台菜单数据
 *
 * 菜单结构为三层：分组(group) ▸ 二级分组(subGroup) ▸ 菜单项(menu)，
 * 四种布局（小标题 / 折叠 / 纵向分类 / 横向分类）共用同一份 menu.json，仅渲染外壳不同。
 */

/** 菜单项类型 */
export interface MenuItem {
  key: string // 菜单唯一标识
  name: string // 菜单名称
  icon: string // 菜单图标（支持 @wot-ui/ui 图标名或图片路径）
  url?: string // 跳转路径
  iconColor?: string // 图标颜色（可选）
  visible?: boolean // 是否显示，默认 true
  permission?: string // 权限标识（可选）
  permissions?: string[] // 权限标识列表（任一匹配即展示）
  onlyPc?: boolean // 仅 PC 端可用（移动端点击跳转至提示页）
}

/** 二级分组类型 */
export interface MenuSubGroup {
  key: string // 二级分组唯一标识
  name: string // 二级分组名称（空字符串表示不展示小标题，直接平铺菜单）
  menus: MenuItem[] // 二级分组下的菜单列表
}

/** 菜单分组类型 */
export interface MenuGroup {
  key: string // 分组唯一标识
  name: string // 分组名称
  subGroups: MenuSubGroup[] // 二级分组列表
  menus: MenuItem[] // 分组下的全部菜单（由二级分组拍平得到，便于搜索/常用等场景）
}

/** 工作台菜单布局：section=小标题分组 / accordion=折叠 / sidebar=纵向分类 / tabs=横向分类 */
export type MenuLayout = 'section' | 'accordion' | 'sidebar' | 'tabs'

/** 分类布局（sidebar/tabs）中「我的常用」标签页的标识 */
export const FAVORITE_TAB_KEY = '__fav'

const LAYOUT_STORAGE_KEY = 'workbenchMenuLayout'

/** 当前菜单布局（全局共享 + 本地持久化） */
export const menuLayout = ref<MenuLayout>((uni.getStorageSync(LAYOUT_STORAGE_KEY) as MenuLayout) || 'sidebar')

/** 切换菜单布局 */
export function setMenuLayout(layout: MenuLayout) {
  menuLayout.value = layout
  uni.setStorageSync(LAYOUT_STORAGE_KEY, layout)
}

/** menu.json 的原始结构（未做权限过滤） */
interface RawSubGroup {
  key: string
  name: string
  visible?: boolean // 是否显示，默认 true
  menus: MenuItem[]
}
interface RawGroup {
  key: string
  name: string
  visible?: boolean // 是否显示，默认 true
  subGroups: RawSubGroup[]
}

const groupsData = (menuConfig as { groups: RawGroup[] }).groups

/** 解析菜单项：onlyPc 落地为「仅 PC 提示页」跳转地址 */
function resolveItem(item: MenuItem): MenuItem {
  if (item.onlyPc) {
    return { ...item, url: ONLY_PC_PAGE }
  }
  return item
}

/** 判断菜单是否有访问权限 */
function hasMenuAccess(item: MenuItem, hasAccessByCodes: (codes: string[]) => boolean) {
  const permissions = [
    item.permission,
    ...(item.permissions || []),
  ].filter(Boolean) as string[]
  return permissions.length === 0 || hasAccessByCodes(permissions)
}

/** 去掉首尾斜杠和 .vue，便于和后台 component 比较 */
function normalizeComponent(component: string): string {
  return component.replace(/^\//, '').replace(/\.vue$/, '').replace(/\/+$/, '')
}

/** 工作台页面 /pages-crm/clue/index 对应后台组件 crm/clue/index */
function backendComponentOf(url?: string): string | undefined {
  if (!url) {
    return undefined
  }
  const path = url.split('?')[0].replace(/\.vue$/, '')
  const matched = path.match(/^\/pages-(.+)$/)
  return matched?.[1]
}

/**
 * 后台 component -> 是否可见。
 * 自身或任一上级 visible 为 false 时视为不可见；同一组件只要有一个可见节点就可见。
 */
function visibleMenuComponents(menus: AuthMenu[] | undefined): Map<string, boolean> {
  const index = new Map<string, boolean>()
  if (!menus?.length) {
    return index
  }
  const walk = (nodes: AuthMenu[], parentShown: boolean) => {
    for (const node of nodes) {
      const shown = parentShown && node.visible !== false
      if (node.component) {
        const key = normalizeComponent(node.component)
        if (key) {
          index.set(key, index.get(key) === true || shown)
        }
      }
      if (node.children?.length) {
        walk(node.children, shown)
      }
    }
  }
  walk(menus, true)
  return index
}

/**
 * 本地入口必须能对上本次 menus 里的 component，且自身和上级都可见。
 * 对不上、不在返回列表里、或上级已关闭的，都不展示。
 */
function shownInBackendMenus(item: MenuItem, index: Map<string, boolean>): boolean {
  const component = backendComponentOf(item.url)
  if (!component || !index.has(component)) {
    return false
  }
  return index.get(component) === true
}

let permissionRefresh: Promise<void> | null = null

/**
 * 重新请求 get-permission-info。
 * 成功后用本次 menus 覆盖当前展示；失败或未登录则清掉菜单树，不用关闭前的结果。
 * 同一次进行中的请求会合并，分组、搜索、常用读到的是同一次成功结果。
 */
export function refreshPermissionMenus(): Promise<void> {
  if (!permissionRefresh) {
    permissionRefresh = (async () => {
      const tokenStore = useTokenStore()
      const userStore = useUserStore()
      userStore.clearPermissionMenus()
      if (!tokenStore.hasLogin) {
        return
      }
      try {
        await userStore.fetchUserInfo()
      } catch {
        userStore.clearPermissionMenus()
      }
    })().finally(() => {
      permissionRefresh = null
    })
  }
  return permissionRefresh
}

/**
 * 获取所有菜单分组数据（带显隐、权限和后台菜单过滤）
 *
 * 隐藏 menu.json 里 visible 为 false 的分组和菜单；过滤掉没有权限的菜单项；
 * 再按最近一次成功的后台 menus 过滤：对不上 component、不在列表里、自身或上级不可见的都不展示。
 * 空的二级分组和大分组均不展示。分组、二级分组、菜单的展示顺序均以 menu.json 为准。
 */
export function getMenuGroups(): MenuGroup[] {
  const { hasAccessByCodes } = useAccess()
  const backendMenus = visibleMenuComponents(useUserStore().menus)
  const result: MenuGroup[] = []
  for (const group of groupsData) {
    if (group.visible === false) {
      continue
    }
    const subGroups: MenuSubGroup[] = []
    for (const sub of group.subGroups) {
      if (sub.visible === false) {
        continue
      }
      const menus = sub.menus
        .filter(menu => menu.visible !== false && hasMenuAccess(menu, hasAccessByCodes) && shownInBackendMenus(menu, backendMenus))
        .map(resolveItem)
      if (menus.length > 0) {
        subGroups.push({ key: sub.key, name: sub.name, menus })
      }
    }
    if (subGroups.length === 0) {
      continue
    }
    result.push({
      key: group.key,
      name: group.name,
      subGroups,
      menus: subGroups.flatMap(sub => sub.menus),
    })
  }
  return result
}

/** 获取所有菜单项（扁平化） */
export function getAllMenuItems(): MenuItem[] {
  return getMenuGroups().flatMap(group => group.menus)
}

/** 根据 key 获取菜单项 */
export function getMenuItemByKey(key: string): MenuItem | undefined {
  return getAllMenuItems().find(item => item.key === key)
}

/** 可搜索菜单项（带分组上下文，便于搜索结果展示「所属模块」） */
export interface SearchableMenuItem extends MenuItem {
  groupName: string // 所属分组名
  subName: string // 所属二级分组名
}

/** 获取所有可搜索菜单（带分组上下文，已做权限过滤） */
export function getSearchableMenus(): SearchableMenuItem[] {
  const result: SearchableMenuItem[] = []
  for (const group of getMenuGroups()) {
    for (const sub of group.subGroups) {
      for (const menu of sub.menus) {
        result.push({ ...menu, groupName: group.name, subName: sub.name })
      }
    }
  }
  return result
}

/**
 * 菜单跳转逻辑（菜单网格、搜索页共用）
 *
 * 处理：开发中提示、最近使用记录、tabBar 页 switchTab、普通页 navigateTo、失败兜底。
 */
export function useMenuNavigate() {
  const toast = useToast()
  const userStore = useUserStore()

  function navigateToMenu(menu: MenuItem) {
    if (!menu.url) {
      toast.show('功能开发中')
      return
    }

    // 跳转成功后才记录最近使用（仅真实可跳转的菜单，排除「仅 PC」提示页），避免失败跳转污染
    const recordRecent = () => {
      if (!menu.onlyPc) {
        userStore.addRecentMenu(menu.key)
      }
    }

    const { path, query } = parseUrl(menu.url)

    if (isTabBarPage(path)) {
      // switchTab 不接受 query 参数，改用 globalData 传递
      if (Object.keys(query).length > 0) {
        setTabParams(query)
      }
      uni.switchTab({
        url: path,
        success: recordRecent,
        fail: () => {
          toast.show('页面不存在')
        },
      })
    } else {
      uni.navigateTo({
        url: menu.url,
        success: recordRecent,
        fail: () => {
          toast.show('页面不存在')
        },
      })
    }
  }

  return { navigateToMenu }
}
