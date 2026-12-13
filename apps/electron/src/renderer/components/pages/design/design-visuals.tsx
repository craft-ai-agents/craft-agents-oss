import * as React from 'react'
import { Brush, SquareMousePointer, TextSelect, type LucideIcon } from 'lucide-react'
import type { TFunction } from 'i18next'
import { cn } from '@/lib/utils'
import type { PageDesignAnnotation, PageDesignAnnotationKind } from '../../../../shared/page-design'

export const DESIGN_KIND_ICON: Record<PageDesignAnnotationKind, LucideIcon> = {
  text: TextSelect,
  element: SquareMousePointer,
  area: Brush,
}

/**
 * One line naming what an annotation points at, for the editor and the panel.
 * Everything in it was reported by the page: render it as text only.
 */
export function designTargetExcerpt(annotation: PageDesignAnnotation, t: TFunction): string {
  const { kind, target } = annotation
  if (kind === 'text') return `“${target.quote?.exact ?? ''}”`
  if (kind === 'element') {
    const element = target.element
    return element ? `<${element.tag}> ${element.text}`.trim() : ''
  }
  // The element the stroke is in says more than the pieces it happens to cover.
  const elements = target.within ? [target.within] : (target.covered ?? [])
  const names = elements.map(element => `<${element.tag}>`).join(', ')
  if (!names) return t('pages.design.kind.area')
  const heading = target.within?.heading
  return t('pages.design.areaOver', { elements: heading ? `${names} · ${heading}` : names })
}

/** The annotation's number, as on its pin in the page. */
export function DesignPin({ number, active = false }: { number: number; active?: boolean }) {
  return (
    <span
      className={cn(
        'grid size-5 shrink-0 place-items-center rounded-full text-caption font-semibold tabular-nums',
        active ? 'bg-accent-solid text-on-accent' : 'bg-accent-tint-strong text-accent',
      )}
    >
      {number}
    </span>
  )
}
