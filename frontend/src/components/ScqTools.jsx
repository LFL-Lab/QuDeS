import { useEffect, useState } from 'react'
import { api } from '../api/client.js'
import { fmt } from '../utils/results.js'
import { DataTable, Field, RunButton, Select } from './ScqControls.jsx'

const FREQ_UNITS = ['GHz', 'MHz', 'kHz', 'Hz', 'K', 'eV', 'ns', 'rad/ns']
const PHYSICAL = [
  { value: 'capacitance', label: 'C (fF) → EC (GHz)' },
  { value: 'inductance', label: 'L (nH) → EL (GHz)' },
  { value: 'current', label: 'Ic (nA) → EJ (GHz)' },
  { value: 'EC', label: 'EC (GHz) → C (fF)' },
  { value: 'EL', label: 'EL (GHz) → L (nH)' },
  { value: 'EJ', label: 'EJ (GHz) → Ic (nA)' },
]

/** The result lines of a circuit conversion: every `name_unit` key of the answer as `name = value unit`. */
function circuitResultLines(answer) {
  return Object.entries(answer)
    .filter(([key]) => key.includes('_'))
    .map(([key, value]) => {
      const [name, unit] = key.split('_')
      return `${name} = ${fmt(value, 6)} ${unit}`
    })
}

/** The rows of the settings table: scqubits' own settings, then the units and the app's limits. */
function settingsRows(about) {
  return [
    ...Object.entries(about.settings).map(([k, v]) => ({ key: k, k: `scqubits.settings.${k}`, v: String(v) })),
    { key: 'units', k: 'units', v: `${about.units} (fixed: every value on the sheet is in GHz)` },
    { key: 'dim', k: 'largest Hilbert space', v: String(about.limits.dim) },
    { key: 'ev', k: 'most levels in one diagonalization', v: String(about.limits.evals) },
    { key: 'pt', k: 'most points in a sweep / map', v: `${about.limits.sweep_points} / ${about.limits.sweep_points_2d}` },
    { key: 'tl', k: 'time limit of a sweep', v: `${about.limits.time_limit_s} s` },
  ]
}

/**
 * The Units & about tab of the scqubits analysis.
 *
 * It shows the scqubits version and the settings in force, and offers two converters, both done by scqubits' own
 * conversion in the backend. One gives a frequency or energy in GHz, MHz, K, eV or as a period. The other gives the
 * energy EC, EL or EJ behind a capacitance, inductance or critical current, and back.
 */
export default function ScqTools() {
  const [about, setAbout] = useState(null)
  const [aboutError, setAboutError] = useState('')
  const [freq, setFreq] = useState({ value: '5', unit: 'GHz' })
  const [freqOut, setFreqOut] = useState(null)
  const [phys, setPhys] = useState({ value: '80', kind: 'capacitance' })
  const [physOut, setPhysOut] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    api.schematic.scq
      .about()
      .then(setAbout)
      .catch((e) => setAboutError(e.message))
  }, [])

  // One conversion by the backend: the answer goes to `show`, a refusal or a failed request to the error line.
  async function convert(show, ...args) {
    setError('')
    const answer = await api.schematic.scq.convert(...args).catch((e) => ({ ok: false, error: e.message }))
    if (answer.ok) show(answer)
    else setError(answer.error)
  }
  const convertFreq = () => convert(setFreqOut, 'frequency', Number(freq.value), freq.unit)
  const convertPhys = () => convert(setPhysOut, phys.kind, Number(phys.value))

  const physText = physOut && circuitResultLines(physOut)

  return (
    <div className="scq-tab">
      <section className="hb-setup">
        <h4>scqubits</h4>
        {aboutError && <p className="sim-error">{aboutError}</p>}
        {about && (
          <>
            <p data-testid="scq-about">
              scqubits {about.scqubits} · qutip {about.qutip} · SciPy {about.scipy} · NumPy {about.numpy}. Energies in {about.units} (h = 1), times in {about.time_unit}.
            </p>
            <DataTable
              testId="scq-settings"
              columns={[
                { key: 'k', label: 'Setting' },
                { key: 'v', label: 'Value' },
              ]}
              rows={settingsRows(about)}
            />
            <p className="muted">{about.note}</p>
          </>
        )}
      </section>

      <section className="hb-setup">
        <h4>Frequency and energy</h4>
        <div className="hb-row">
          <Field label="Value" value={freq.value} onChange={(v) => setFreq({ ...freq, value: v })} aria="Frequency value" />
          <Select label="Unit" value={freq.unit} onChange={(v) => setFreq({ ...freq, unit: v })} options={FREQ_UNITS.map((u) => ({ value: u, label: u }))} aria="Frequency unit" narrow />
          <RunButton small onClick={convertFreq}>
            Convert
          </RunButton>
        </div>
        {freqOut && (
          <p data-testid="scq-freq-out">
            {fmt(freqOut.GHz, 6)} GHz = {fmt(freqOut.MHz, 6)} MHz = {fmt(freqOut.K, 6)} K = {fmt(freqOut.eV, 6)} eV · period {fmt(freqOut.period_ns, 6)} ns · ω = {fmt(freqOut.omega_rad_per_ns, 6)} rad/ns
          </p>
        )}
      </section>

      <section className="hb-setup">
        <h4>Circuit energies</h4>
        <p className="muted">EC = e²/2C, EL = Φ0²/(4π²L), EJ = Φ0 Ic/2π, all as energies in GHz (h = 1), as scqubits converts them. The same conversion happens when you type 10fF, 2nH or 30nA in a part.</p>
        <div className="hb-row">
          <Field label="Value" value={phys.value} onChange={(v) => setPhys({ ...phys, value: v })} aria="Circuit value" />
          <Select label="Convert" value={phys.kind} onChange={(v) => setPhys({ ...phys, kind: v })} options={PHYSICAL} aria="Circuit conversion" />
          <RunButton small onClick={convertPhys}>
            Convert
          </RunButton>
        </div>
        {physText && <p data-testid="scq-phys-out">{physText.join(' · ')}</p>}
      </section>
      {error && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
    </div>
  )
}
