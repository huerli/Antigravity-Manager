import { Link, useLocation } from 'react-router-dom';
import { NavigationDropdown } from './NavDropdowns';
import { isActive, getCurrentNavItem, type NavItem } from './constants';
import { useConfigStore } from '../../stores/useConfigStore';

interface NavMenuProps {
    navItems: NavItem[];
}

/**
 * 导航菜单组件 - 独立处理响应式
 */
export function NavMenu({ navItems }: NavMenuProps) {
    const location = useLocation();
    const { isMenuItemHidden } = useConfigStore();

    // 过滤隐藏的菜单项
    const visibleNavItems = navItems.filter(item => !isMenuItemHidden(item.path));

    return (
        <>
            {/* 文字胶囊 (≥ 1248px) */}
            <nav aria-label="Primary" className="max-[1247px]:hidden flex max-w-[min(960px,calc(100vw-320px))] items-center gap-0.5 bg-gray-100 dark:bg-base-200 rounded-full p-1">
                {visibleNavItems.map((item) => {
                    const active = isActive(location.pathname, item.path);

                    return (
                        <Link
                            key={item.path}
                            to={item.path}
                            draggable="false"
                            aria-current={active ? 'page' : undefined}
                            className={`
                                min-w-0 px-2
                                py-2 
                                rounded-full 
                                text-[13px] leading-5
                                font-medium 
                                transition-all 
                                whitespace-nowrap
                                inline-flex
                                items-center
                                gap-1.5
                                focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500
                                ${active
                                    ? 'bg-gray-900 text-white shadow-sm dark:bg-white dark:text-gray-900'
                                    : 'text-gray-700 hover:text-gray-900 hover:bg-gray-200 dark:text-gray-400 dark:hover:text-base-content dark:hover:bg-base-100'
                                }
                            `}
                        >
                            <span className="truncate" title={item.label}>{item.label}</span>
                        </Link>
                    );
                })}
            </nav>

            {/* 图标胶囊 (700px - 1248px) */}
            <nav aria-label="Primary icon navigation" className="max-[699px]:hidden min-[1248px]:hidden flex items-center gap-0.5 bg-gray-100 dark:bg-base-200 rounded-full p-1">
                {visibleNavItems.map((item) => {
                    const active = isActive(location.pathname, item.path);
                    return (
                        <Link
                            key={item.path}
                            to={item.path}
                            draggable="false"
                            aria-label={item.label}
                            aria-current={active ? 'page' : undefined}
                            className={`
                                p-2
                                rounded-full
                                transition-all
                                focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500
                                ${active
                                    ? 'bg-gray-900 text-white shadow-sm dark:bg-white dark:text-gray-900'
                                    : 'text-gray-700 hover:text-gray-900 hover:bg-gray-200 dark:text-gray-400 dark:hover:text-base-content dark:hover:bg-base-100'
                                }
                            `}
                            title={item.label}
                        >
                            <item.icon className="w-5 h-5" aria-hidden="true" />
                        </Link>
                    );
                })}
            </nav>

            {/* 图标+文字下拉 (375px - 700px) */}
            <div className="max-[374px]:hidden min-[700px]:hidden block">
                <NavigationDropdown
                    navItems={visibleNavItems}
                    isActive={(path) => isActive(location.pathname, path)}
                    getCurrentNavItem={() => getCurrentNavItem(location.pathname, visibleNavItems)}
                    onNavigate={() => { }}
                    showLabel={true}
                />
            </div>

            {/* 图标下拉 (< 375px) */}
            <div className="min-[375px]:hidden">
                <NavigationDropdown
                    navItems={visibleNavItems}
                    isActive={(path) => isActive(location.pathname, path)}
                    getCurrentNavItem={() => getCurrentNavItem(location.pathname, visibleNavItems)}
                    onNavigate={() => { }}
                    showLabel={false}
                />
            </div>
        </>
    );
}
