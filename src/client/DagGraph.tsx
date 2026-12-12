/**
 * Dependency graph for one template version or one run.
 *
 * Drawn as plain SVG rather than with a graph library: the browser bundle shares
 * the page's React runtime and offers no React DOM, so a canvas layout engine
 * would have to be hand-rolled anyway. A layered layout computed here keeps the
 * component dependency-free, testable, and readable at any zoom.
 *
 * Layout is left-to-right by default: the first level holds roots, edges point
 * to the right, and every level is one column. The toolbar flips direction,
 * resets the view, goes fullscreen, and exports the graph as a PNG.
 * @module dsh-pipeline/client/DagGraph
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconDownloadOutlineRegular,
  IconFullscreenOutlineRegular,
  IconRefreshOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { layoutDag } from '../dag.ts'
import type { DagDirection, DagLayout } from '../dag.ts'
import type { Translate } from './contract.ts'
import { fill } from './locales.ts'
import type { TaskStatus } from './wire.ts'

/** One node the graph draws: identity, state, and its upstream edges. */
export interface DagGraphTask {
  id: string
  /** Display name; defaults to the id. */
  title?: string | undefined
  status: TaskStatus
  dependsOn: readonly string[]
  /** Secondary line: provider, model, or expected artifact. */
  subtitle?: string | undefined
  /** First line of the task instruction, shown in the side panel. */
  detail?: string | undefined
  /** Human-readable instruction headline, shown in the side panel under the id. */
  instruction?: string | undefined
  /** Rework round this node is on; above 1 it is drawn as a badge. */
  round?: number | undefined
  /** Who is accountable for this node, as the template declared it. */
  owner?: string | undefined
  /** Whether this node judges its inputs instead of producing an artifact. */
  check?: boolean | undefined
}

/** One spliced template version's nodes, drawn as a dashed frame behind them. */
export interface DagGraphGroup {
  id: string
  /** Frame label, e.g. `fact-check · v2`. */
  label: string
  /** Node ids the frame encloses. */
  taskIds: readonly string[]
}

/** Props of the graph. */
export interface DagGraphProps {
  tasks: readonly DagGraphTask[]
  t: Translate
  /** Spliced instances, drawn as labelled frames; absent for a hand-written graph. */
  groups?: readonly DagGraphGroup[] | undefined
  /** Called with the task id when a node is activated. */
  onSelect?: ((id: string) => void) | undefined
  /** Node id drawn as selected. */
  selected?: string | undefined
  /** Name used for the exported file. */
  exportName?: string | undefined
  /** Extra summary shown in the toolbar legend. */
  note?: ReactNode
}

const NODE_WIDTH = 184
// Four lines now: state, title, subtitle, owner — the owner gets its own line
// rather than sharing the subtitle's, where a long either would collide.
const NODE_HEIGHT = 84
const PADDING = 24
const MIN_ZOOM = 0.35
const MAX_ZOOM = 1.8

/**
 * Where each node's rework round comes from.
 *
 * The badge is a property of the drawn node, not of the graph's shape: sending
 * work back does not add an edge, because an edge back would make the layout's
 * acyclic assumption false and the graph unreadable.
 * @param task - the node being drawn.
 * @returns the round, when it is above the first.
 */
function roundOf(task: DagGraphTask): number | undefined {
  return (task.round ?? 1) > 1 ? task.round : undefined
}

/** Icon glyph per state, so status never depends on colour alone. */
const STATUS_GLYPH: Record<TaskStatus, string> = {
  pending: '○',
  in_progress: '◐',
  // A gate is a pause a person owns, not a stall: the glyph reads as "held"
  // beside the running glyph and the finished dot, and never depends on colour.
  awaiting_human: '⏸',
  done: '●',
  failed: '✕',
  skipped: '⤼',
}

/**
 * Whether a status's glyph must be drawn rather than typed.
 *
 * The pause glyph is not in every font a host may resolve, and a node whose
 * state marker renders as tofu is exactly the failure the glyph exists to
 * prevent. Two bars are the same shape with no font involved — the same reason
 * `docs/diagrams/` draws `⤼` as a path.
 * @param status - the task state.
 * @returns whether to draw bars instead of a character.
 */
function hasDrawnGlyph(status: TaskStatus): boolean {
  return status === 'awaiting_human'
}

/**
 * Lay a task list out once per graph or direction change.
 * @param tasks - the graph.
 * @param direction - layout direction.
 * @returns the layout with coordinates.
 */
function layoutOf(tasks: readonly DagGraphTask[], direction: DagDirection): DagLayout {
  return layoutDag(tasks.map(task => ({ id: task.id, depends_on: task.dependsOn })), {
    direction,
    nodeWidth: NODE_WIDTH,
    nodeHeight: NODE_HEIGHT,
  })
}

/**
 * The graph, its toolbar, and its node detail.
 * @param props - tasks, translator, and selection wiring.
 * @returns the interactive graph.
 */
export function DagGraph({ tasks, t, groups, onSelect, selected, exportName, note }: DagGraphProps) {
  const [direction, setDirection] = useState<DagDirection>('LR')
  const [zoom, setZoom] = useState(1)
  const [expanded, setExpanded] = useState(false)
  const [hovered, setHovered] = useState<string | undefined>(undefined)
  const [inlineSelected, setInlineSelected] = useState<string | undefined>(undefined)
  const rootRef = useRef<HTMLDivElement | null>(null)

  const layout = useMemo(() => layoutOf(tasks, direction), [tasks, direction])
  // A group frames the nodes it contributed; the frame is a reading aid for the
  // composition, not a scheduling boundary — the graph is one flat pipeline.
  const groupBoxes = useMemo(() => {
    return (groups ?? []).flatMap((group, index) => {
      const nodes = group.taskIds.flatMap(id => {
        const node = layout.nodes.find(item => item.id === id)
        return node === undefined ? [] : [node]
      })
      if (nodes.length === 0) return []
      const left = Math.min(...nodes.map(node => node.x)) - 12
      // Extra headroom above the first node leaves room for the frame's label
      // without shrinking the node spacing.
      const top = Math.min(...nodes.map(node => node.y)) - 30
      const right = Math.max(...nodes.map(node => node.x + NODE_WIDTH)) + 12
      const bottom = Math.max(...nodes.map(node => node.y + NODE_HEIGHT)) + 12
      return [{ id: group.id, label: group.label, x: left, y: top, width: right - left, height: bottom - top, tone: index % 3 }]
    })
  }, [groups, layout])
  const active = selected ?? inlineSelected
  const activeTask = tasks.find(task => task.id === active)
  const inspected = activeTask ?? tasks.find(task => task.id === hovered)

  const byId = useMemo(() => new Map(tasks.map(task => [task.id, task])), [tasks])

  const clamp = useCallback((next: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next)), [])

  // Fullscreen is a document-level state; Escape and the browser's own exit both
  // land here, so the button's label stays truthful without extra bookkeeping.
  useEffect(() => {
    const sync = () => { setExpanded(document.fullscreenElement === rootRef.current) }
    document.addEventListener('fullscreenchange', sync)
    return () => { document.removeEventListener('fullscreenchange', sync) }
  }, [])

  const select = useCallback((id: string) => {
    setInlineSelected(id)
    onSelect?.(id)
  }, [onSelect])

  const toggleFullscreen = useCallback(() => {
    const root = rootRef.current
    if (root === null) return
    if (document.fullscreenElement === root) {
      void document.exitFullscreen().catch(() => undefined)
      return
    }
    if (typeof root.requestFullscreen !== 'function') return
    void root.requestFullscreen().catch(() => undefined)
  }, [])

  const exportPng = useCallback(() => {
    const svg = rootRef.current?.querySelector('svg')
    if (svg === null || svg === undefined) return
    const clone = svg.cloneNode(true) as SVGSVGElement
    // Inline the theme's resolved colours: a serialized SVG cannot resolve the
    // page's custom properties.
    const styles = getComputedStyle(svg)
    for (const [token, fallback] of [['--dsw-alias-bg-base', '#ffffff'], ['--dsw-alias-label-primary', '#111111']] as const) {
      const value = styles.getPropertyValue(token).trim()
      clone.style.setProperty(token, value === '' ? fallback : value)
    }
    const markup = new XMLSerializer().serializeToString(clone)
    const blob = new Blob([markup], { type: 'image/svg+xml;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const image = new Image()
    image.onload = () => {
      const scale = 2
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(svg.clientWidth * scale))
      canvas.height = Math.max(1, Math.round(svg.clientHeight * scale))
      const context = canvas.getContext('2d')
      if (context === null) { URL.revokeObjectURL(url); return }
      context.scale(scale, scale)
      context.drawImage(image, 0, 0)
      URL.revokeObjectURL(url)
      canvas.toBlob(result => {
        if (result === null) return
        const href = URL.createObjectURL(result)
        const link = document.createElement('a')
        link.href = href
        link.download = `${exportName ?? 'pipeline-dag'}.png`
        link.click()
        URL.revokeObjectURL(href)
      }, 'image/png')
    }
    image.onerror = () => { URL.revokeObjectURL(url) }
    image.src = url
  }, [exportName])

  const viewBox = `${-PADDING} ${-PADDING} ${layout.width + PADDING * 2} ${layout.height + PADDING * 2}`

  return (
    <div className="dsh-pipeline-dag" ref={rootRef} data-expanded={expanded ? 'true' : 'false'}>
      <div className="dsh-pipeline-dagBar">
        <div className="dsh-pipeline-dagLegend">
          {(['pending', 'in_progress', 'awaiting_human', 'done', 'failed', 'skipped'] as const).map(status => (
            <span key={status} className="dsh-pipeline-dagLegendItem" data-status={status}>
              <span aria-hidden>{STATUS_GLYPH[status]}</span>
              {t(`task.status.${status}`)}
            </span>
          ))}
          {note}
        </div>
        <div className="dsh-pipeline-dagTools">
          <button type="button" className="dsh-pipeline-iconButton" title={t('dag.layout')} aria-label={t('dag.layout')} onClick={() => { setDirection(current => current === 'LR' ? 'TB' : 'LR') }}>
            {direction === 'LR' ? '⇅' : '⇄'}
          </button>
          <button type="button" className="dsh-pipeline-iconButton" title={t('dag.zoomOut')} aria-label={t('dag.zoomOut')} onClick={() => { setZoom(current => clamp(current - 0.15)) }}>
            <IconChevronDownOutlineRegular size={14} aria-hidden />
          </button>
          <span className="dsh-pipeline-dagZoom">{Math.round(zoom * 100)}%</span>
          <button type="button" className="dsh-pipeline-iconButton" title={t('dag.zoomIn')} aria-label={t('dag.zoomIn')} onClick={() => { setZoom(current => clamp(current + 0.15)) }}>
            <IconChevronUpOutlineRegular size={14} aria-hidden />
          </button>
          <button type="button" className="dsh-pipeline-iconButton" title={t('dag.reset')} aria-label={t('dag.reset')} onClick={() => { setZoom(1) }}>
            <IconRefreshOutlineRegular size={14} aria-hidden />
          </button>
          <button type="button" className="dsh-pipeline-iconButton" data-active={expanded ? 'true' : 'false'} title={expanded ? t('dag.exitFullscreen') : t('dag.fullscreen')} aria-label={expanded ? t('dag.exitFullscreen') : t('dag.fullscreen')} onClick={toggleFullscreen}>
            <IconFullscreenOutlineRegular size={14} aria-hidden />
          </button>
          <button type="button" className="dsh-pipeline-iconButton" title={t('dag.export')} aria-label={t('dag.export')} onClick={exportPng}>
            <IconDownloadOutlineRegular size={14} aria-hidden />
          </button>
        </div>
      </div>

      <div className="dsh-pipeline-dagBody">
        <div className="dsh-pipeline-dagCanvas" style={{ height: expanded ? '100%' : undefined }}>
          <svg
            className="dsh-pipeline-dagSvg"
            viewBox={viewBox}
            style={{ transform: `scale(${zoom})` }}
            role="img"
            aria-label={t('dag.label')}
          >
            <defs>
              <marker id="dsh-pipeline-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" />
              </marker>
            </defs>
            {groupBoxes.length === 0 ? null : (
              <g className="dsh-pipeline-dagGroups">
                {groupBoxes.map(box => (
                  <g key={box.id} className="dsh-pipeline-dagGroup" data-tone={box.tone}>
                    <rect x={box.x} y={box.y} width={box.width} height={box.height} rx={12} className="dsh-pipeline-dagGroupBox" />
                    <text x={box.x + 12} y={box.y + 16} className="dsh-pipeline-dagGroupLabel">
                      {clip(box.label, 46)}
                    </text>
                  </g>
                ))}
              </g>
            )}
            <g className="dsh-pipeline-dagEdges">
              {layout.edges.map(edge => {
                const source = layout.nodes.find(node => node.id === edge.source)
                const target = layout.nodes.find(node => node.id === edge.target)
                if (source === undefined || target === undefined) return null
                const horizontal = direction === 'LR'
                const from = horizontal
                  ? { x: source.x + NODE_WIDTH, y: source.y + NODE_HEIGHT / 2 }
                  : { x: source.x + NODE_WIDTH / 2, y: source.y + NODE_HEIGHT }
                const to = horizontal
                  ? { x: target.x, y: target.y + NODE_HEIGHT / 2 }
                  : { x: target.x + NODE_WIDTH / 2, y: target.y }
                const mid = horizontal ? (from.x + to.x) / 2 : (from.y + to.y) / 2
                const path = horizontal
                  ? `M ${from.x} ${from.y} C ${mid} ${from.y}, ${mid} ${to.y}, ${to.x} ${to.y}`
                  : `M ${from.x} ${from.y} C ${from.x} ${mid}, ${to.x} ${mid}, ${to.x} ${to.y}`
                // An edge into a running task is the one still moving data, so it
                // takes the running style; every other edge follows its source.
                const targetStatus = byId.get(edge.target)?.status
                const state = targetStatus === 'in_progress'
                  ? 'in_progress'
                  : byId.get(edge.source)?.status ?? 'pending'
                return (
                  <path
                    key={`${edge.source}->${edge.target}`}
                    d={path}
                    className="dsh-pipeline-dagEdge"
                    data-status={state}
                    markerEnd="url(#dsh-pipeline-arrow)"
                  />
                )
              })}
            </g>
            <g className="dsh-pipeline-dagNodes">
              {layout.nodes.map(node => {
                const task = byId.get(node.id)
                if (task === undefined) return null
                const isActive = task.id === active
                return (
                  <g
                    key={task.id}
                    className="dsh-pipeline-dagNode"
                    data-status={task.status}
                    data-selected={isActive ? 'true' : 'false'}
                    transform={`translate(${node.x} ${node.y})`}
                    role="button"
                    tabIndex={0}
                    aria-label={`${task.title ?? task.id}, ${t(`task.status.${task.status}`)}`}
                    onClick={() => { select(task.id) }}
                    onFocus={() => { setHovered(task.id) }}
                    onBlur={() => { setHovered(undefined) }}
                    onMouseEnter={() => { setHovered(task.id) }}
                    onMouseLeave={() => { setHovered(undefined) }}
                    onKeyDown={event => {
                      if (event.key !== 'Enter' && event.key !== ' ') return
                      event.preventDefault()
                      select(task.id)
                    }}
                  >
                    <rect width={NODE_WIDTH} height={NODE_HEIGHT} rx={8} className="dsh-pipeline-dagNodeBox" />
                    <circle cx={14} cy={18} r={4} className="dsh-pipeline-dagDot" />
                    {hasDrawnGlyph(task.status)
                      ? (
                        <g className="dsh-pipeline-dagPause" aria-hidden>
                          <rect x={24} y={12} width={3.5} height={11} rx={1.2} />
                          <rect x={30} y={12} width={3.5} height={11} rx={1.2} />
                        </g>
                      )
                      : (
                        <text x={24} y={22} className="dsh-pipeline-dagState">
                          {STATUS_GLYPH[task.status]}
                        </text>
                      )}
                    <text x={hasDrawnGlyph(task.status) ? 40 : 32} y={22} className="dsh-pipeline-dagState">
                      {t(`task.status.${task.status}`)}
                    </text>
                    <text x={12} y={44} className="dsh-pipeline-dagTitle">
                      {clip(task.title ?? task.id, 22)}
                    </text>
                    <text x={12} y={60} className="dsh-pipeline-dagSubtitle">
                      {clip(subtitleOf(task, t), 30)}
                    </text>
                    {task.owner === undefined
                      ? null
                      : (
                        <text x={12} y={76} className="dsh-pipeline-dagOwner">
                          {clip(fill(t('dag.owner'), { name: task.owner }), 30)}
                        </text>
                      )}
                    {/* A rework round is drawn on the node itself: the graph keeps
                        its acyclic layout, so an earlier round cannot be an edge. */}
                    {roundOf(task) === undefined
                      ? null
                      : (
                        <text x={NODE_WIDTH - 8} y={22} textAnchor="end" className="dsh-pipeline-dagRound">
                          {fill(t('task.round'), { n: roundOf(task) ?? 1 })}
                        </text>
                      )}
                    {task.check === true
                      ? (
                        <text x={NODE_WIDTH - 8} y={76} textAnchor="end" className="dsh-pipeline-dagCheck">
                          {t('dag.check')}
                        </text>
                      )
                      : null}
                  </g>
                )
              })}
            </g>
          </svg>
          {tasks.length === 0 ? <p className="dsh-pipeline-dagEmpty">{t('dag.empty')}</p> : null}
        </div>

        {inspected === undefined
          ? null
          : (
            <aside className="dsh-pipeline-dagAside" aria-label={t('dag.detail')}>
              <header className="dsh-pipeline-dagAsideHead">
                <span className="dsh-pipeline-status" data-status={inspected.status}>{t(`task.status.${inspected.status}`)}</span>
                <span className="dsh-pipeline-dagAsideId">{inspected.id}</span>
              </header>
              <p className="dsh-pipeline-dagAsideTitle">{inspected.instruction ?? inspected.title ?? inspected.id}</p>
              {inspected.dependsOn.length === 0
                ? <p className="dsh-pipeline-dagAsideMeta">{t('dag.noDependencies')}</p>
                : (
                  <p className="dsh-pipeline-dagAsideMeta">
                    {t('dag.dependsOn')}: {inspected.dependsOn.join(', ')}
                  </p>
                )}
              {inspected.subtitle === undefined ? null : <p className="dsh-pipeline-dagAsideMeta">{inspected.subtitle}</p>}
              {inspected.detail === undefined ? null : <p className="dsh-pipeline-dagAsideDetail">{inspected.detail}</p>}
              {onSelect === undefined ? null : (
                <button type="button" className="dsh-pipeline-refresh" onClick={() => { select(inspected.id) }}>
                  {t('dag.openTask')}
                </button>
              )}
            </aside>
          )}
      </div>
    </div>
  )
}

/**
 * Second line of a node. An explicit subtitle wins; otherwise the line says what
 * the task waits for, unless the task id is already visible there — repeating a
 * small id reads as a rendering bug.
 * @param task - the node's task.
 * @param t - translator.
 * @returns the subtitle text.
 */
function subtitleOf(task: DagGraphTask, t: Translate): string {
  if (task.subtitle !== undefined && task.subtitle !== '') return task.subtitle
  if (task.dependsOn.length === 0) return t('dag.noDependencies')
  const edges = `← ${task.dependsOn.join(', ')}`
  return edges === task.id ? t('dag.noDependencies') : edges
}

/**
 * Clip a label to a character budget that leaves room for the node width.
 * @param value - label text.
 * @param limit - maximum characters.
 * @returns the label, ellipsized when it is longer.
 */
function clip(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`
}
