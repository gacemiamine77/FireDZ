import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Bar, BarChart, CartesianGrid, Cell, Legend, Line, LineChart, ResponsiveContainer, Scatter, ScatterChart, Tooltip, XAxis, YAxis, ZAxis, ReferenceLine } from 'recharts';
import { ALERT_STATUS_LABELS, SOURCE_LABELS, type AlertStatus, type SourceType } from '@fdz/shared';
import { api } from '../services/api';
import { useRealtime } from '../services/realtime';
import { Card, ErrorMsg, useData } from '../components/ui';
import { useAuth } from '../services/auth';

const GREEN = '#22583b';
const ORANGE = '#c2410c';

function Kpi({ label, value, sub, tone = 'default', to }: { label: string; value: string | number; sub?: string; tone?: 'default' | 'alert' | 'warn'; to?: string }) {
  const c = tone === 'alert' ? 'text-red-700' : tone === 'warn' ? 'text-amber-700' : 'text-gray-900';
  const body = (
    <div className="h-full rounded-lg border border-gray-200 bg-white p-3 shadow-sm transition hover:border-forest-400">
      <div className="text-xs font-medium text-gray-500">{label}</div>
      <div className={`mt-1 text-2xl font-semibold tabular-nums ${c}`}>{value}</div>
      {sub && <div className="text-xs text-gray-500">{sub}</div>}
    </div>
  );
  return to ? <Link to={to}>{body}</Link> : body;
}

const nf = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 });

export default function DashboardPage() {
  const { territory } = useAuth();
  const [includeDemo, setIncludeDemo] = useState(true);
  const s = useData(() => api('/dashboard/summary', { params: { demo: includeDemo ? undefined : 'false' } }), [includeDemo]);
  useRealtime(['alert:upsert', 'fire:upsert', 'layers:refresh'], () => s.reload());
  const k = s.data?.kpi;

  return (
    <div className="space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-semibold">{!territory || territory.mode === 'national' ? 'Tableau de bord national' : `Tableau de bord – ${territory.libelle}`}</h1>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="accent-forest-700" checked={includeDemo} onChange={(e) => setIncludeDemo(e.target.checked)} />Inclure les données de démonstration</label>
      </div>
      <ErrorMsg error={s.error} />
      {k && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-6">
          <Kpi label="Incendies actifs" value={k.active_fires} tone={k.active_fires > 0 ? 'alert' : 'default'} to="/incendies" />
          <Kpi label="Alertes en attente" value={k.pending_alerts} sub="nouvelles / à vérifier / en cours" tone={k.pending_alerts > 0 ? 'warn' : 'default'} to="/alertes" />
          <Kpi label="Alertes confirmées" value={k.confirmed_alerts} />
          <Kpi label="Détections thermiques (24 h)" value={k.detections_24h} />
          <Kpi label="Missions de vérification ouvertes" value={k.open_missions} />
          <Kpi label="Temps moyen de vérification" value={k.avg_verification_min !== null ? `${nf.format(k.avg_verification_min)} min` : '—'} sub="1re observation → décision" />
          <Kpi label="Drones disponibles" value={`${k.drones_available} / ${k.drones_total}`} to="/moyens" />
          <Kpi label="Stations météo opérationnelles" value={`${k.stations_operational} / ${k.stations_total}`} to="/moyens" />
          <Kpi label="Incendies (année en cours)" value={k.fires_this_year} />
          <Kpi label="Surface brûlée – saison" value={`${nf.format(k.burned_season_ha)} ha`} sub="depuis le 1er juin" />
          <Kpi label="Surface brûlée – cumul base" value={`${nf.format(k.burned_total_ha)} ha`} sub="dernier périmètre observé par feu" />
        </div>
      )}
      {s.data && (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card title="Alertes et incendies – 14 derniers jours">
            <ResponsiveContainer width="100%" height={220}>
              <BarChart data={s.data.alertsDaily}><CartesianGrid strokeDasharray="3 3" vertical={false} />
                <XAxis dataKey="day" tickFormatter={(d) => d.slice(5)} fontSize={11} /><YAxis allowDecimals={false} fontSize={11} /><Tooltip /><Legend />
                <Bar dataKey="alerts" name="Alertes" fill="#9ca3af" /><Bar dataKey="fires" name="Devenues incendies" fill={ORANGE} />
              </BarChart>
            </ResponsiveContainer>
          </Card>
          <Card title="Observations par source – 30 jours">
            <ResponsiveContainer width="100%" height={220}>
              <BarChart data={s.data.alertsBySource.map((x: any) => ({ ...x, label: SOURCE_LABELS[x.source_type as SourceType] }))} layout="vertical" margin={{ left: 40 }}>
                <CartesianGrid strokeDasharray="3 3" horizontal={false} /><XAxis type="number" allowDecimals={false} fontSize={11} /><YAxis type="category" dataKey="label" width={130} fontSize={11} /><Tooltip />
                <Bar dataKey="n" name="Observations" fill={GREEN} />
              </BarChart>
            </ResponsiveContainer>
          </Card>
          <Card title="Surface brûlée par wilaya (ha)">
            <ResponsiveContainer width="100%" height={260}>
              <BarChart data={s.data.firesByWilaya}><CartesianGrid strokeDasharray="3 3" vertical={false} />
                <XAxis dataKey="wilaya" fontSize={10} angle={-35} textAnchor="end" height={60} interval={0} /><YAxis fontSize={11} /><Tooltip />
                <Bar dataKey="area_ha" name="Surface (ha)" fill={ORANGE} />
              </BarChart>
            </ResponsiveContainer>
          </Card>
          <Card title="Évolution annuelle">
            <ResponsiveContainer width="100%" height={260}>
              <BarChart data={s.data.firesByYear}><CartesianGrid strokeDasharray="3 3" vertical={false} />
                <XAxis dataKey="year" fontSize={11} /><YAxis yAxisId="a" fontSize={11} /><YAxis yAxisId="b" orientation="right" fontSize={11} /><Tooltip /><Legend />
                <Bar yAxisId="a" dataKey="fires" name="Incendies" fill={GREEN} /><Bar yAxisId="b" dataKey="area_ha" name="Surface (ha)" fill={ORANGE} />
              </BarChart>
            </ResponsiveContainer>
          </Card>
          <Card title="Répartition par type de végétation">
            <ResponsiveContainer width="100%" height={240}>
              <BarChart data={s.data.firesByVegetation} layout="vertical" margin={{ left: 60 }}>
                <CartesianGrid strokeDasharray="3 3" horizontal={false} /><XAxis type="number" fontSize={11} /><YAxis type="category" dataKey="vegetation" width={170} fontSize={10} /><Tooltip />
                <Bar dataKey="area_ha" name="Surface (ha)" fill={ORANGE} />
              </BarChart>
            </ResponsiveContainer>
          </Card>
          <Card title="Conditions météorologiques – moyenne des stations, 48 h">
            <ResponsiveContainer width="100%" height={240}>
              <LineChart data={s.data.weatherTrend}><CartesianGrid strokeDasharray="3 3" vertical={false} />
                <XAxis dataKey="hour" tickFormatter={(h) => h.slice(11, 13) + 'h'} fontSize={11} minTickGap={20} /><YAxis fontSize={11} /><Tooltip /><Legend />
                <Line dataKey="temperature" name="Température (°C)" stroke="#dc2626" dot={false} /><Line dataKey="humidity" name="Humidité (%)" stroke="#2563eb" dot={false} />
                <Line dataKey="wind" name="Vent (km/h)" stroke={GREEN} dot={false} />
              </LineChart>
            </ResponsiveContainer>
          </Card>
          <Card title="Alertes par statut">
            <ResponsiveContainer width="100%" height={220}>
              <BarChart data={s.data.alertsByStatus.map((x: any) => ({ ...x, label: ALERT_STATUS_LABELS[x.status as AlertStatus].fr }))}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} /><XAxis dataKey="label" fontSize={10} interval={0} angle={-20} textAnchor="end" height={55} /><YAxis allowDecimals={false} fontSize={11} /><Tooltip />
                <Bar dataKey="n" name="Alertes">{s.data.alertsByStatus.map((x: any) => <Cell key={x.status} fill={['incendie_actif', 'confirmee'].includes(x.status) ? ORANGE : GREEN} />)}</Bar>
              </BarChart>
            </ResponsiveContainer>
          </Card>
          <Card title="Surfaces observées vs simulées (simulations rétrospectives)">
            {!s.data.observedVsSimulated?.length ? (
              <p className="py-10 text-center text-sm text-gray-500">Aucune simulation comparée à des périmètres observés.<br />Lancer une simulation avec l'option « Comparer aux périmètres observés ultérieurs ».</p>
            ) : (
              <ResponsiveContainer width="100%" height={240}>
                <ScatterChart margin={{ bottom: 10 }}><CartesianGrid strokeDasharray="3 3" />
                  <XAxis type="number" dataKey="observee_ha" name="Observée" unit=" ha" fontSize={11} /><YAxis type="number" dataKey="simulee_ha" name="Simulée" unit=" ha" fontSize={11} />
                  <ZAxis range={[60, 60]} /><Tooltip cursor={{ strokeDasharray: '3 3' }} /><Legend />
                  <ReferenceLine segment={[{ x: 0, y: 0 }, { x: Math.max(...s.data.observedVsSimulated.map((p: any) => Number(p.observee_ha))), y: Math.max(...s.data.observedVsSimulated.map((p: any) => Number(p.observee_ha))) }]} stroke="#9ca3af" strokeDasharray="4 4" />
                  {[...new Set(s.data.observedVsSimulated.map((p: any) => p.model_id))].map((m: any, i: number) => (
                    <Scatter key={m} name={m} data={s.data.observedVsSimulated.filter((p: any) => p.model_id === m).map((p: any) => ({ ...p, observee_ha: Number(p.observee_ha), simulee_ha: Number(p.simulee_ha) }))} fill={['#dc2626', '#2563eb', '#7c3aed', '#059669'][i % 4]} />
                  ))}
                </ScatterChart>
              </ResponsiveContainer>
            )}
          </Card>
        </div>
      )}
    </div>
  );
}
