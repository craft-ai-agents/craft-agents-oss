/**
 * Drag input shared by the two places a page can be dragged to a group: the
 * library grid and the sidebar's Pages list.
 */

import { PointerSensor, TouchSensor, useSensor, useSensors, type DropAnimation } from '@dnd-kit/core'

/**
 * Mouse and pen only. A touch also fires pointer events, and whichever sensor
 * sees its activator first owns the gesture: left to this one, a finger would
 * start a drag after 6px and the browser would cancel it as a scroll. Touches
 * go to the TouchSensor, which waits for a press-and-hold.
 */
class MousePointerSensor extends PointerSensor {
  static activators = [
    {
      eventName: 'onPointerDown' as const,
      handler: ({ nativeEvent }: { nativeEvent: PointerEvent }) =>
        nativeEvent.pointerType !== 'touch' && nativeEvent.isPrimary && nativeEvent.button === 0,
    },
  ]
}

/** Mouse: drag after 6px. Touch: press and hold, so a swipe still scrolls. */
export function usePageDragSensors() {
  return useSensors(
    useSensor(MousePointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
  )
}

/** "Nothing happened": the dragged copy travels back to where it came from. */
const TRAVEL_BACK: DropAnimation = { duration: 280, easing: 'cubic-bezier(0.2, 0.9, 0.3, 1)' }

/** The travel-back animation, unless motion is reduced (`--motion-scale: 0`). */
export function travelBackAnimation(): DropAnimation | null {
  const scale = getComputedStyle(document.documentElement).getPropertyValue('--motion-scale').trim()
  return scale === '0' ? null : TRAVEL_BACK
}
