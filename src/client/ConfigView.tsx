/**
 * The template configuration view: what the template *is*, as an artifact.
 *
 * A pipeline's configuration is data — a versioned task graph with runtime
 * defaults — so the page shows it the way an operator reads a config file: the
 * raw JSON (copyable, the same shape `pipeline_template` accepts) next to the
 * effective per-node configuration after all layers resolve.
 *
 * The raw view is the authored source of truth; the resolved table answers the
 * question the raw view cannot: "what model will this node actually run on?"
 * @module dsh-pipeline/client/ConfigView
 */

import { useMemo, useState } from 'react'
import type { Translate } from './contract.ts'
import { fill } from './locales.ts'
import type { TemplateSummaryView, TemplateVersionView } from './wire.ts'

/** Props of the config view. */
export interface ConfigViewProps {
  t: Translate
  template: TemplateSummaryView
  version: TemplateVersionView | undefined
  /** The plugin default provider, as reported by the Host. */
  defaultProvider: string
}

/** Where one resolved value came from. */
export type ConfigLayer = 'plugin' | 'template' | 'task'

/** One resolved field of a node's configuration. */
export interface ResolvedField {
  value: string | number
  layer: ConfigLayer
}

/** The runtime fields a node can configure. */
const FIELDS = ['provider', 'model', 'reasoningEffort', 'maxTokens', 'agentPreset'] as const
/** One configurable field. */
type Field = typeof FIELDS[number]

/** Localized field labels. */
const FIELD_LABEL: Record<Field, string> = {
  provider: 'provider',
  model: 'model',
  reasoningEffort: 'reasoningEffort',
  maxTokens: 'maxTokens',
  agentPreset: 'agentPreset',
}

/**
 * Resolve one node's effective configuration against the template defaults and
 * the plugin default.
 *
 * This mirrors the Host's resolver; the page recomputes it so the view works for
 * a template version that has never run (and so a run's stored config is only
 * needed for the run detail).
 * @param task - the version's task.
 * @param defaults - the version's defaults.
 * @param defaultProvider - the plugin's default provider.
 * @returns field → resolved value and layer, for the fields that resolve.
 */
export function resolveNode(
  task: TemplateVersionView['tasks'][number],
  defaults: TemplateVersionView['defaults'],
  defaultProvider: string,
): Partial<Record<Field, ResolvedField>> {
  const pick = (
    fromTask: string | number | undefined,
    fromTemplate: string | number | undefined,
    fallback?: string | number,
  ): ResolvedField | undefined => {
    if (fromTask !== undefined) return { value: fromTask, layer: 'task' }
    if (fromTemplate !== undefined) return { value: fromTemplate, layer: 'template' }
    return fallback === undefined ? undefined : { value: fallback, layer: 'plugin' }
  }
  return {
    provider: pick(task.agent, defaults?.provider, defaultProvider) as ResolvedField,
    ...collapse('model', pick(task.model, defaults?.model)),
    ...collapse('reasoningEffort', pick(task.reasoningEffort, defaults?.reasoningEffort)),
    ...collapse('maxTokens', pick(task.maxTokens, defaults?.maxTokens)),
    ...collapse('agentPreset', pick(task.agentPreset, defaults?.agentPreset)),
  }
}

/**
 * Keep one optional entry, so an unset field stays absent from the record.
 * @param field - the field name.
 * @param resolved - the resolved field, or undefined.
 * @returns `{}` or a one-entry record.
 */
function collapse(field: Field, resolved: ResolvedField | undefined): Partial<Record<Field, ResolvedField>> {
  return resolved === undefined ? {} : { [field]: resolved }
}

/**
 * Render the configuration view.
 * @param props - the template, the selected version, and the plugin default.
 * @returns the raw JSON and the resolved per-node table.
 */
export function ConfigView({ t, template, version, defaultProvider }: ConfigViewProps) {
  const [copied, setCopied] = useState(false)
  const raw = useMemo(() => JSON.stringify(configDocument(template, version), null, 2), [template, version])
  const nodes = version?.tasks.map(task => ({
    task,
    resolved: resolveNode(task, version.defaults, defaultProvider),
  })) ?? []

  const copy = () => {
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
    if (clipboard === undefined) return
    void clipboard.writeText(raw).then(() => {
      setCopied(true)
      setTimeout(() => { setCopied(false) }, 1500)
    }).catch(() => undefined)
  }

  return (
    <div className="dsh-pipeline-config">
      <section className="dsh-pipeline-section">
        <header className="dsh-pipeline-sectionHead">
          <h2 className="dsh-pipeline-sectionTitle">{t('config.rawTitle')}</h2>
          <p className="dsh-pipeline-sectionHint">{t('config.rawHint')}</p>
          <button type="button" className="dsh-pipeline-refresh" onClick={copy}>
            {copied ? t('config.copied') : t('config.copy')}
          </button>
        </header>
        <pre className="dsh-pipeline-pre dsh-pipeline-configRaw">{raw}</pre>
      </section>

      <section className="dsh-pipeline-section">
        <header className="dsh-pipeline-sectionHead">
          <h2 className="dsh-pipeline-sectionTitle">{t('config.resolvedTitle')}</h2>
          <p className="dsh-pipeline-sectionHint">{t('config.resolvedHint')}</p>
        </header>
        {nodes.length === 0
          ? <p className="dsh-pipeline-pageNote">{t('config.noTasks')}</p>
          : (
            <div className="dsh-pipeline-tableWrap">
              <table className="dsh-pipeline-table">
                <thead>
                  <tr>
                    <th scope="col">ID</th>
                    {FIELDS.map(field => <th key={field} scope="col">{FIELD_LABEL[field]}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {nodes.map(({ task, resolved }) => (
                    <tr key={task.id}>
                      <td className="dsh-pipeline-mono">{task.id}</td>
                      {FIELDS.map(field => {
                        const entry = resolved[field]
                        return (
                          <td key={field}>
                            {entry === undefined
                              ? <span className="dsh-pipeline-configUnset">—</span>
                              : (
                                <span className="dsh-pipeline-configValue" data-layer={entry.layer}>
                                  <span className="dsh-pipeline-mono">{String(entry.value)}</span>
                                  <span className="dsh-pipeline-configLayer">{t(`config.layer.${entry.layer}`)}</span>
                                </span>
                              )}
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </section>

      <section className="dsh-pipeline-section">
        <header className="dsh-pipeline-sectionHead">
          <h2 className="dsh-pipeline-sectionTitle">{t('config.layersTitle')}</h2>
        </header>
        <ol className="dsh-pipeline-configLayers">
          <li>{fill(t('config.layerOrder.plugin'), { provider: defaultProvider })}</li>
          <li>{t('config.layerOrder.template')}</li>
          <li>{t('config.layerOrder.task')}</li>
          <li>{t('config.layerOrder.run')}</li>
        </ol>
      </section>
    </div>
  )
}

/**
 * Build the copyable configuration document for one template version.
 *
 * It is the same shape `pipeline_template` accepts, so an operator can take the
 * JSON, edit it, and append it as a new version — the view is a config file, not
 * a description of one.
 * @param template - the template.
 * @param version - the selected version, or the current one.
 * @returns the document to show and copy.
 */
export function configDocument(template: TemplateSummaryView, version: TemplateVersionView | undefined): unknown {
  return {
    template_id: template.id,
    name: template.name,
    ...template.description === undefined ? {} : { description: template.description },
    ...version === undefined || version.defaults === undefined ? {} : { defaults: version.defaults },
    tasks: (version?.tasks ?? []).map(task => ({
      id: task.id,
      do: task.do,
      ...task.dependsOn.length === 0 ? {} : { depends_on: task.dependsOn },
      ...task.agent === undefined ? {} : { agent: task.agent },
      ...task.model === undefined ? {} : { model: task.model },
      ...task.reasoningEffort === undefined ? {} : { reasoningEffort: task.reasoningEffort },
      ...task.maxTokens === undefined ? {} : { maxTokens: task.maxTokens },
      ...task.agentPreset === undefined ? {} : { agentPreset: task.agentPreset },
      ...task.output === undefined ? {} : { output: task.output },
    })),
  }
}
