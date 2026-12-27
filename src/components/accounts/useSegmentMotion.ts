import { useLayoutEffect, useRef, type RefObject } from 'react';

// Snapshot only explicit selections, including the current position of a sliding marker.
// Background refreshes and filtering must not start a new animation.
export function useSegmentMotion(
    panel: RefObject<HTMLElement | null>,
    selection: unknown,
    markerSelector: string,
    itemSelector?: string,
) {
    const before = useRef<{
        marker?: DOMRect;
        items: Map<Element, DOMRect>;
    } | null>(null);
    useLayoutEffect(() => {
        const from = before.current;
        before.current = null;
        if (!from || !panel.current) return;
        const animations = new Set<Animation>();
        function move(el: Element, start: DOMRect, duration: number) {
            const end = el.getBoundingClientRect();
            if (!start.width || !end.width) return;
            const x = start.left - end.left;
            const y = start.top - end.top;
            const scale = start.width / end.width;
            if (!x && !y && scale === 1) return;
            const animation = el.animate(
                [{ transform: `translate(${x}px, ${y}px) scaleX(${scale})` }, { transform: 'none' }],
                { duration, easing: 'cubic-bezier(.22, 1, .36, 1)' },
            );
            animations.add(animation);
            animation.onfinish = () => animations.delete(animation);
        }
        const marker = panel.current.querySelector(markerSelector);
        if (marker && from.marker) move(marker, from.marker, 220);
        for (const [item, rect] of from.items) {
            if (item.isConnected) move(item, rect, 280);
        }
        return () => animations.forEach((animation) => animation.cancel());
    }, [panel, selection, markerSelector]);

    return () => {
        const root = panel.current;
        if (!root) return;
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || !Element.prototype.animate)
            return;
        const items = new Map<Element, DOMRect>();
        if (itemSelector) {
            for (const item of root.querySelectorAll(itemSelector)) {
                items.set(item, item.getBoundingClientRect());
            }
        }
        before.current = { items, marker: root.querySelector(markerSelector)?.getBoundingClientRect() };
    };
}
