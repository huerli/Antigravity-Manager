import { CLIENT_ORDER, type ClientTarget } from '../../utils/dashboardGreeting';

export const sortFields = ['default', 'reset', '5h', 'weekly', 'priority'] as const;
export type Sort = { field: (typeof sortFields)[number]; ascending: boolean };
type View = { client: ClientTarget; sort: Sort };

// The desktop process outlives a lightweight WebView. Keep just one pair of display
// preferences, and ignore it after a restart. Browser views use memory only.
const run = (globalThis as typeof globalThis & { __AG_APP_RUN__?: string }).__AG_APP_RUN__;
const key = 'dashboard_view';

function initialView(): View {
    const defaults: View = { client: 'agy', sort: { field: 'priority', ascending: true } };
    if (!run) return defaults;
    try {
        const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
        if (
            saved?.run === run &&
            CLIENT_ORDER.includes(saved.client) &&
            sortFields.includes(saved.sort?.field) &&
            typeof saved.sort.ascending === 'boolean'
        ) {
            return { client: saved.client, sort: saved.sort };
        }
    } catch {
        // Unavailable storage or invalid saved data.
    }
    return defaults;
}

export const dashboardView = initialView();

export function rememberView(change: Partial<View>) {
    Object.assign(dashboardView, change);
    if (!run) return;
    try {
        localStorage.setItem(key, JSON.stringify({ run, ...dashboardView }));
    } catch {
        // The in-memory selection still survives navigation between pages.
    }
}
