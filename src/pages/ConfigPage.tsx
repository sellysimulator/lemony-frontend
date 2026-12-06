import { useEffect, useId, useMemo, useState, type ReactElement, type ReactNode } from 'react'
import { CalendarDays, CircleCheck, CircleX, Clock, CloudSun, CupSoda, Info, LoaderCircle, Package, RotateCcw, Users } from 'lucide-react'
import { useLocation, useNavigate } from 'react-router-dom'
import Layout from '../components/shared/Layout'
import LoadingSpinner from '../components/shared/LoadingSpinner'
import Select from '../components/shared/Select'
import { CheckboxField, NumberField, RangeField, Section, SubCard } from '../components/config/fields'
import InfoButton from '../components/config/docs/InfoButton'
import PacksEditor from '../components/config/PacksEditor'
import { DocsConfigContext } from '../components/config/docs/docsContext'
import { IngredientIcon, PersonIcon, WeatherIcon } from '../components/shared/icons'
import { errorMessage, retryAfterMs } from '../api/http'
import { getConfigDefaults, getConfigPreview } from '../api/rest'
import { createGame } from '../api/socketHandlers'
import { useGameStore } from '../store/gameStore'
import {
  INGREDIENTS,
  PERSON_TYPES,
  RECIPE_INGREDIENTS,
  WEATHER_TYPES,
  type ConfigPreview,
  type GameConfig,
  type IngredientConfig,
  type Limits,
  type PersonPreferences,
  type Tolerance,
  type Tolerances,
  type Weather,
} from '../types/game'
import { money } from '../utils/format'
import type { RouteDescriptor } from '../routes/registry'

const PREVIEW_DEBOUNCE_MS = 400

/** The server's nightly chance to spoil (`hazard[n - 1]` for night n), as small bars; empty until it arrives. */
function HazardPreview(props: { cfg: IngredientConfig; hazard: number[] | null; stale: boolean }): ReactElement {
  // The x-axis: at least a few nights past max days, so a one-night ingredient (ice) still reads as a ramp to 100%.
  const days = Math.min(Math.max(props.cfg.max_days + 1, 4), 14)
  const hazard = props.hazard
  return (
    <figure className={`rounded-lg bg-surface-sunken/60 p-3 ${props.stale ? 'opacity-50' : ''}`} aria-label="Nightly chance to spoil by age" aria-busy={props.stale || !hazard}>
      <figcaption className="mb-2 text-xs font-semibold">Nightly chance to spoil{hazard ? '' : ' …'}</figcaption>
      <div className="flex h-12 items-end gap-0.5">
        {Array.from({ length: days }, (_, i) => {
          const p = hazard?.[i] ?? 0
          return (
            <div
              key={i}
              className="flex-1 rounded-t bg-warn"
              style={{ height: `${Math.max(p * 100, 3)}%` }}
              title={`Night ${i + 1}: ${Math.round(p * 100)}%`}
            />
          )
        })}
      </div>
      <div className="mt-1 flex justify-between text-xs text-ink-muted">
        <span>night 1</span>
        <span>night {days}</span>
      </div>
    </figure>
  )
}

/**
 * The server's figure for the busiest day this config allows, beside the cap on it; when the
 * cap is what refused the config, also the server's reason. "…" until the server has judged it.
 */
function CustomersPerDay(props: { preview: ConfigPreview | null; limit: number; stale: boolean }): ReactElement {
  const figure = props.preview?.customers_per_day ?? null
  // The server sends a figure with `valid: false` only when the cap refused the config.
  const refused = props.preview?.valid === false && figure !== null
  return (
    <div className={`rounded-lg bg-surface-sunken/60 p-3 text-sm ${props.stale ? 'opacity-50' : ''}`} aria-busy={props.stale || figure === null}>
      <p className={`flex items-center gap-2 font-semibold ${refused ? 'text-bad' : ''}`}>
        <Users aria-hidden className="size-4 shrink-0" />
        Up to {figure === null ? '…' : figure.toLocaleString('en')} customers a day (limit {props.limit.toLocaleString('en')})
      </p>
      {refused && props.preview?.message ? <p className="mt-1 text-bad">{props.preview.message}</p> : null}
    </div>
  )
}

/** A labelled run of fields inside a card. */
function FieldGroup(props: { title: string; children: ReactNode }): ReactElement {
  return (
    <div role="group" aria-label={props.title} className="space-y-3">
      <h3 className="text-xs font-extrabold tracking-wider text-ink-muted uppercase">{props.title}</h3>
      {props.children}
    </div>
  )
}

function SelectField(props: { label: string; value: string; options: readonly string[]; info?: ReactNode; onChange(value: string): void }): ReactElement {
  const id = useId()
  return (
    <div>
      <div className="flex min-h-7 items-center gap-1">
        <label htmlFor={id} className="text-sm font-semibold">
          {props.label}
        </label>
        {props.info}
      </div>
      {/* Not nested in the label: a click on an option would bubble to it and reopen the list. */}
      <Select
        id={id}
        value={props.value}
        options={props.options.map((o) => ({ value: o, label: o.charAt(0).toUpperCase() + o.slice(1) }))}
        onChange={props.onChange}
        className="mt-1 w-full"
      />
    </div>
  )
}

function ConfigPage(): ReactElement {
  const navigate = useNavigate()
  const location = useLocation()
  // "Play again" hands over the settings of the game just played; otherwise start from the defaults.
  const [handed] = useState(() => (location.state as { config?: GameConfig } | null)?.config ?? null)
  const [defaults, setDefaults] = useState<GameConfig | null>(null)
  // Every bound comes from the server; this screen hand-copies none.
  const [limits, setLimits] = useState<Limits | null>(null)
  const [config, setConfig] = useState<GameConfig | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  // The server's verdict and figures, tagged with the config they were computed for; any edit
  // makes them stale ("checking"), and the figures stay on screen, dimmed, until the next reply.
  const [preview, setPreview] = useState<{
    for: GameConfig | null
    reply: ConfigPreview | null
    error: string | null
  }>({ for: null, reply: null, error: null })
  const { creating, justCreated, lastError } = useGameStore()
  // Bumped to ask again for the same config after a rate-limited (429) preview.
  const [previewRetry, setPreviewRetry] = useState(0)

  useEffect(() => {
    getConfigDefaults()
      .then((d) => {
        setDefaults(d.config)
        setLimits(d.limits)
        setConfig(structuredClone(handed ?? d.config))
      })
      .catch((err) => setLoadError(errorMessage(err, 'Could not load the default configuration.')))
  }, [handed])

  // The server owns the rules and every figure: ask it, never re-implement them here. A
  // rate-limited answer (429) is asked again after its Retry-After, so Start is never left off
  // for good: the verdict gates it.
  // react-doctor-disable-next-line react-doctor/effect-needs-cleanup -- the cleanup clears both timers (debounce and 429 retry) and drops late replies
  useEffect(() => {
    if (!config) return
    let live = true
    let retry: ReturnType<typeof setTimeout> | undefined
    const timer = setTimeout(() => {
      getConfigPreview(config)
        .then((reply) => live && setPreview({ for: config, reply, error: null }))
        .catch((err) => {
          if (!live) return
          setPreview((prev) => ({ for: config, reply: prev.reply, error: errorMessage(err, 'Some values are not valid numbers.') }))
          const wait = retryAfterMs(err)
          if (wait !== null) retry = setTimeout(() => live && setPreviewRetry((n) => n + 1), wait)
        })
    }, PREVIEW_DEBOUNCE_MS)
    return () => {
      live = false
      clearTimeout(timer)
      clearTimeout(retry)
    }
  }, [config, previewRetry])

  useEffect(() => {
    if (!justCreated) return
    useGameStore.setState({ justCreated: false })
    navigate('/play')
  }, [justCreated, navigate])

  useEffect(() => {
    if (lastError?.code === 'ACTIVE_GAME_EXISTS' && config) {
      if (confirm('You have a game in progress. Abandon it and start this new one?')) createGame(config, true)
      useGameStore.setState({ lastError: null })
    }
  }, [lastError, config])

  // What the help reads: the draft, the server's limits and its latest figures (stale while an
  // edit waits for its reply). Built above the early returns, as a hook must be.
  const docsConfig = useMemo(
    () => (config && limits ? { config, limits, preview: preview.reply, stale: preview.for !== config } : null),
    [config, limits, preview.reply, preview.for],
  )

  if (loadError) {
    return (
      <Layout>
        <p className="text-bad">{loadError}</p>
      </Layout>
    )
  }
  if (!config || !defaults || !limits) {
    return (
      <Layout>
        <LoadingSpinner size="lg" label="Loading defaults…" />
      </Layout>
    )
  }

  const update = (fn: (c: GameConfig) => void) =>
    setConfig((prev) => {
      if (!prev) return prev
      const next = structuredClone(prev)
      fn(next)
      return next
    })
  const setPerson = <K extends keyof PersonPreferences>(kind: (typeof PERSON_TYPES)[number], key: K, value: PersonPreferences[K]) =>
    update((c) => {
      c.people_preferences[kind][key] = value
    })
  const setTolerance = (kind: (typeof PERSON_TYPES)[number], factor: keyof Tolerances, side: keyof Tolerance, value: number) =>
    update((c) => {
      c.people_preferences[kind].tolerances[factor][side] = value
    })
  const setIngredient = <K extends keyof IngredientConfig>(name: (typeof INGREDIENTS)[number], key: K, value: IngredientConfig[K]) =>
    update((c) => {
      c.ingredients[name][key] = value
    })

  const checking = preview.for !== config
  const valid = !preview.error && preview.reply?.valid === true
  const message = preview.error ?? preview.reply?.message ?? null
  const canStart = valid && !checking && !creating
  const figures = preview.reply

  return (
    <Layout>
      <DocsConfigContext.Provider value={docsConfig}>
        <div className="mx-auto max-w-3xl">
          <div className="mb-6 flex flex-wrap items-end gap-4">
            <div className="min-w-0 flex-1">
              <h1 className="text-3xl font-extrabold">Configure your stand</h1>
              <p className="mt-1 text-ink-muted">
                Every rule of the world is editable. Tap <Info aria-label="the info icon" className="inline size-4 align-[-0.15em] text-brand-strong" /> to see
                what a value does.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setConfig(structuredClone(defaults))}
              className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-stone-300 bg-surface-raised px-3 py-2 text-sm font-semibold hover:border-brand-strong"
            >
              <RotateCcw aria-hidden className="size-4" /> Reset to defaults
            </button>
          </div>

          <div className="space-y-5">
            <Section title="Game" icon={<CalendarDays aria-hidden className="size-5 text-brand-strong" />} info={<InfoButton doc="game" />}>
              <div className="space-y-3">
                <NumberField
                  label="Number of days"
                  min={limits.num_days.min}
                  max={limits.num_days.max}
                  value={config.num_days}
                  info={<InfoButton doc="num_days" />}
                  onChange={(v) => update((c) => void (c.num_days = Math.round(v)))}
                />
                <NumberField
                  label="Starting cash"
                  min={limits.starting_cash.min}
                  max={limits.starting_cash.max}
                  step={1}
                  suffix="$"
                  value={config.starting_cash}
                  info={<InfoButton doc="starting_cash" />}
                  onChange={(v) => update((c) => void (c.starting_cash = v))}
                />
              </div>
            </Section>

            <Section
              title="Hours, temperature and price"
              icon={<Clock aria-hidden className="size-5 text-brand-strong" />}
              info={<InfoButton doc="hours_section" />}
            >
              <div className="space-y-3">
                <RangeField
                  label="Opening hours"
                  bounds={limits.hour}
                  value={config.min_max_values.hour}
                  info={<InfoButton doc="hour" />}
                  onChange={(r) => update((c) => void (c.min_max_values.hour = r))}
                />
                <RangeField
                  label="Temperature"
                  suffix="°C"
                  step={0.5}
                  bounds={limits.temperature}
                  value={config.min_max_values.temperature}
                  info={<InfoButton doc="temperature" />}
                  onChange={(r) => update((c) => void (c.min_max_values.temperature = r))}
                />
                <RangeField
                  label="Cup price"
                  suffix="$"
                  step={limits.price_step}
                  bounds={limits.price}
                  value={config.min_max_values.price}
                  info={<InfoButton doc="price" />}
                  onChange={(r) => update((c) => void (c.min_max_values.price = r))}
                />
              </div>
            </Section>

            <Section title="Recipe limits" icon={<CupSoda aria-hidden className="size-5 text-brand-strong" />} info={<InfoButton doc="recipe_section" />}>
              <div className="space-y-3">
                {RECIPE_INGREDIENTS.map((name) => (
                  <RangeField
                    key={name}
                    label={
                      <span>
                        <IngredientIcon name={name} /> {name.charAt(0).toUpperCase() + name.slice(1)} per cup
                      </span>
                    }
                    bounds={limits.per_cup}
                    value={config.min_max_values[name]}
                    info={<InfoButton doc={`range_${name}`} />}
                    onChange={(r) => update((c) => void (c.min_max_values[name] = r))}
                  />
                ))}
              </div>
            </Section>

            <Section title="Weather" icon={<CloudSun aria-hidden className="size-5 text-brand-strong" />} info={<InfoButton doc="weather_section" />}>
              <div className="space-y-3">
                {WEATHER_TYPES.map((w) => (
                  <SubCard
                    key={w}
                    title={
                      <>
                        <WeatherIcon weather={w} /> {w}
                      </>
                    }
                  >
                    <div className="space-y-3">
                      <NumberField
                        compact
                        label="Traffic multiplier"
                        suffix="×"
                        step={0.05}
                        min={limits.weather_multiplier.min}
                        max={limits.weather_multiplier.max}
                        value={config.weather_multipliers[w]}
                        info={<InfoButton doc="traffic_multiplier" weather={w} />}
                        onChange={(v) => update((c) => void (c.weather_multipliers[w] = v))}
                      />
                      <RangeField
                        label="Temperature range"
                        suffix="°C"
                        step={0.5}
                        bounds={limits.temperature}
                        value={config.weather_temperature_ranges[w]}
                        info={<InfoButton doc="weather_range" weather={w} />}
                        onChange={(r) => update((c) => void (c.weather_temperature_ranges[w] = r))}
                      />
                    </div>
                  </SubCard>
                ))}
              </div>
            </Section>

            <Section title="Customers" icon={<Users aria-hidden className="size-5 text-brand-strong" />} info={<InfoButton doc="customers_section" />}>
              <div className="space-y-3">
                {/* A backend older than the cap sends no `customers_per_day` limit: no line then. */}
                {limits.customers_per_day ? (
                  <CustomersPerDay preview={figures} limit={limits.customers_per_day.max} stale={checking} />
                ) : null}
                <NumberField
                  label="Recipe effect on price"
                  step={0.05}
                  min={limits.quality_swing.min}
                  max={limits.quality_swing.max}
                  value={config.quality_swing}
                  info={<InfoButton doc="quality_swing" />}
                  onChange={(v) => update((c) => void (c.quality_swing = v))}
                />
                <NumberField
                  label="Starting popularity"
                  step={0.05}
                  min={limits.starting_popularity.min}
                  max={limits.starting_popularity.max}
                  value={config.starting_popularity}
                  info={<InfoButton doc="starting_popularity" />}
                  onChange={(v) => update((c) => void (c.starting_popularity = v))}
                />
                {PERSON_TYPES.map((kind) => {
                  const p = config.people_preferences[kind]
                  return (
                    <SubCard
                      key={kind}
                      collapsible
                      defaultOpen={kind === 'Child'}
                      title={
                        <>
                          <PersonIcon type={kind} className="size-5" /> {kind}
                        </>
                      }
                      aside={`${p.spawn_per_hour}/h · pays ~${money(p.average_expense)}`}
                    >
                      <div className="space-y-5">
                        <FieldGroup title="Traffic">
                          <NumberField
                            compact
                            label="Base visitors / hour"
                            step={0.5}
                            min={limits.spawn_per_hour.min}
                            max={limits.spawn_per_hour.max}
                            value={p.spawn_per_hour}
                            info={<InfoButton doc="spawn_per_hour" person={kind} />}
                            onChange={(v) => setPerson(kind, 'spawn_per_hour', v)}
                          />
                          <NumberField
                            compact
                            label="Favourite hour"
                            min={limits.hour.min}
                            max={limits.hour.max}
                            value={p.preferred_hour}
                            info={<InfoButton doc="preferred_hour" person={kind} />}
                            onChange={(v) => setPerson(kind, 'preferred_hour', Math.round(v))}
                          />
                          <NumberField
                            compact
                            label="Favourite temperature"
                            suffix="°C"
                            step={0.5}
                            min={limits.temperature.min}
                            max={limits.temperature.max}
                            value={p.preferred_degrees}
                            info={<InfoButton doc="preferred_degrees" person={kind} />}
                            onChange={(v) => setPerson(kind, 'preferred_degrees', v)}
                          />
                          <SelectField
                            label="Favourite weather"
                            value={p.preferred_weather}
                            options={WEATHER_TYPES}
                            info={<InfoButton doc="preferred_weather" person={kind} />}
                            onChange={(v) => setPerson(kind, 'preferred_weather', v as Weather)}
                          />
                        </FieldGroup>
                        <FieldGroup title="Buying">
                          <NumberField
                            compact
                            label="Expects to pay"
                            step={0.05}
                            min={limits.average_expense.min}
                            max={limits.average_expense.max}
                            suffix="$"
                            value={p.average_expense}
                            info={<InfoButton doc="average_expense" person={kind} />}
                            onChange={(v) => setPerson(kind, 'average_expense', v)}
                          />
                          {RECIPE_INGREDIENTS.map((n) => (
                            <NumberField
                              key={n}
                              compact
                              label={
                                <span>
                                  <IngredientIcon name={n} /> Favourite {n}
                                </span>
                              }
                              min={limits.per_cup.min}
                              max={limits.per_cup.max}
                              value={p[`preferred_${n}`]}
                              info={<InfoButton doc={`preferred_${n}`} person={kind} />}
                              onChange={(v) => setPerson(kind, `preferred_${n}`, Math.round(v))}
                            />
                          ))}
                        </FieldGroup>
                        <FieldGroup title="Tolerances">
                          <div className="grid grid-cols-2 gap-3">
                            {RECIPE_INGREDIENTS.flatMap((n) =>
                              (['below', 'above'] as const).map((side) => (
                                <NumberField
                                  key={`${n}-${side}`}
                                  compact
                                  label={
                                    <span>
                                      <IngredientIcon name={n} /> {n.charAt(0).toUpperCase() + n.slice(1)} {side}
                                    </span>
                                  }
                                  step={0.5}
                                  min={limits.tolerance.min}
                                  max={limits.tolerance.max}
                                  value={p.tolerances[n][side]}
                                  info={<InfoButton doc={`tolerance_${n}`} person={kind} />}
                                  onChange={(v) => setTolerance(kind, n, side, v)}
                                />
                              )),
                            )}
                            {(['below', 'above'] as const).map((side) => (
                              <NumberField
                                key={`price-${side}`}
                                compact
                                label={`Price ${side}`}
                                suffix="× budget"
                                step={0.05}
                                min={(side === 'below' ? limits.price_tolerance_below : limits.price_tolerance_above).min}
                                max={(side === 'below' ? limits.price_tolerance_below : limits.price_tolerance_above).max}
                                value={p.tolerances.price[side]}
                                info={<InfoButton doc="tolerance_price" person={kind} />}
                                onChange={(v) => setTolerance(kind, 'price', side, v)}
                              />
                            ))}
                          </div>
                        </FieldGroup>
                      </div>
                    </SubCard>
                  )
                })}
              </div>
            </Section>

            <Section title="Ingredients" icon={<Package aria-hidden className="size-5 text-brand-strong" />} info={<InfoButton doc="ingredients_section" />}>
              <div className="space-y-3">
                {INGREDIENTS.map((name) => {
                  const cfg = config.ingredients[name]
                  return (
                    <SubCard
                      key={name}
                      collapsible
                      defaultOpen={name === 'ice'}
                      title={
                        <>
                          <IngredientIcon name={name} /> {name}
                        </>
                      }
                      aside={`${money(cfg.unit_cost)} / unit${cfg.never_perishes ? ' · never perishes' : ''}`}
                    >
                      <div className="space-y-5">
                        <FieldGroup title="Buying">
                          <NumberField
                            compact
                            label="Cost per unit"
                            step={0.01}
                            min={limits.unit_cost.min}
                            max={limits.unit_cost.max}
                            suffix="$"
                            value={cfg.unit_cost}
                            info={<InfoButton doc="unit_cost" ingredient={name} />}
                            onChange={(v) => setIngredient(name, 'unit_cost', v)}
                          />
                          <PacksEditor
                            cfg={cfg}
                            limits={limits}
                            offers={figures?.ingredients[name]?.packs ?? null}
                            stale={checking}
                            info={<InfoButton doc="packs" ingredient={name} />}
                            onChange={(packs) => setIngredient(name, 'packs', packs)}
                          />
                        </FieldGroup>
                        <FieldGroup title="Spoilage">
                          <CheckboxField
                            label="Never perishes"
                            checked={cfg.never_perishes}
                            info={<InfoButton doc="never_perishes" ingredient={name} />}
                            onChange={(v) => setIngredient(name, 'never_perishes', v)}
                          />
                          {cfg.never_perishes ? null : (
                            <>
                              <NumberField
                                compact
                                label="Fresh days"
                                min={limits.fresh_days.min}
                                max={limits.fresh_days.max}
                                value={cfg.fresh_days}
                                info={<InfoButton doc="fresh_days" ingredient={name} />}
                                onChange={(v) => setIngredient(name, 'fresh_days', Math.round(v))}
                              />
                              <NumberField
                                compact
                                label="Max days"
                                min={limits.max_days.min}
                                max={limits.max_days.max}
                                value={cfg.max_days}
                                info={<InfoButton doc="max_days" ingredient={name} />}
                                onChange={(v) => setIngredient(name, 'max_days', Math.round(v))}
                              />
                              <HazardPreview cfg={cfg} hazard={figures?.ingredients[name]?.hazard ?? null} stale={checking} />
                            </>
                          )}
                        </FieldGroup>
                      </div>
                    </SubCard>
                  )
                })}
              </div>
            </Section>
          </div>

          <div className="sticky bottom-0 mt-6 flex flex-wrap items-center gap-4 rounded-2xl border border-border bg-surface-raised/95 p-4 shadow-lg backdrop-blur">
            <div className="flex-1 text-sm font-semibold" aria-live="polite">
              {checking ? (
                <span className="inline-flex items-center gap-2 text-ink-muted">
                  <LoaderCircle aria-hidden className="size-4 animate-spin" /> Checking…
                </span>
              ) : valid ? (
                <span className="inline-flex items-center gap-2 text-good">
                  <CircleCheck aria-hidden className="size-4" /> Configuration is valid
                </span>
              ) : (
                <span className="inline-flex items-start gap-2 text-bad">
                  <CircleX aria-hidden className="mt-0.5 size-4 shrink-0" /> {message}
                </span>
              )}
            </div>
            <button
              type="button"
              disabled={!canStart}
              onClick={() => createGame(config)}
              className="min-h-11 rounded-xl bg-brand px-6 py-3 font-bold text-ink shadow-sm hover:brightness-95 disabled:opacity-40"
            >
              {creating ? 'Opening…' : `Start ${config.num_days}-day game`}
            </button>
          </div>
        </div>
      </DocsConfigContext.Provider>
    </Layout>
  )
}

export const route: RouteDescriptor = {
  path: '/new',
  guard: 'auth+backend',
  element: <ConfigPage />,
}
