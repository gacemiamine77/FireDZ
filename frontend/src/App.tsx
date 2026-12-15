import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { canAccess, homeFor } from './services/access';
import { useAuth } from './services/auth';
import Layout from './components/Layout';
import LoginPage from './pages/LoginPage';
import PublicReportPage from './pages/PublicReportPage';

const DashboardPage = lazy(() => import('./pages/DashboardPage'));
const MapPage = lazy(() => import('./pages/MapPage'));
const AlertsPage = lazy(() => import('./pages/AlertsPage'));
const ResourcesPage = lazy(() => import('./pages/ResourcesPage'));
const FiresPage = lazy(() => import('./pages/FiresPage'));
const AdminPage = lazy(() => import('./pages/AdminPage'));
const RiskPage = lazy(() => import('./pages/RiskPage'));
const NoticesPage = lazy(() => import('./pages/NoticesPage'));
const SatellitePage = lazy(() => import('./pages/SatellitePage'));
const PreventionPage = lazy(() => import('./pages/PreventionPage'));
const ForecastPage = lazy(() => import('./pages/ForecastPage'));
const OccurrencePage = lazy(() => import('./pages/OccurrencePage'));
const SuiviPage = lazy(() => import('./pages/SuiviPage'));

/** Garde de rubrique : la saisie directe d'une adresse ne contourne pas les droits du profil. */
function G({ children }: { children: React.ReactNode }) {
  const { can } = useAuth();
  const loc = useLocation();
  if (canAccess(loc.pathname, can)) return <>{children}</>;
  if (loc.pathname === '/') return <Navigate to={homeFor(can)} replace />;
  return (
    <div className="p-8">
      <div className="mx-auto max-w-lg rounded-lg border border-amber-300 bg-amber-50 p-5 text-sm text-amber-900">
        <h1 className="mb-1 text-base font-semibold">Rubrique non accessible avec votre profil</h1>
        <p>Cette rubrique ne fait pas partie de vos attributions. En cas de besoin, demandez à un administrateur d'adapter votre rôle.</p>
      </div>
    </div>
  );
}

function Protected() {
  const { user, loading } = useAuth();
  const loc = useLocation();
  if (loading) return <div className="p-8 text-center text-gray-500">Chargement…</div>;
  if (!user) return <Navigate to="/connexion" state={{ from: loc.pathname }} replace />;
  return <Layout />;
}

export default function App() {
  const { user } = useAuth();
  const loc = useLocation();
  return (
    <Suspense fallback={<div className="p-8 text-center text-gray-500">Chargement…</div>}>
      <Routes>
        <Route path="/signaler" element={<PublicReportPage />} />
        <Route path="/connexion" element={user ? <Navigate to={(loc.state as any)?.from ?? '/'} replace /> : <LoginPage />} />
        <Route element={<Protected />}>
          <Route path="/" element={<G><DashboardPage /></G>} />
          <Route path="/carte" element={<G><MapPage /></G>} />
          <Route path="/alertes" element={<G><AlertsPage /></G>} />
          <Route path="/alertes/:id" element={<G><AlertsPage /></G>} />
          <Route path="/moyens" element={<G><ResourcesPage /></G>} />
          <Route path="/incendies" element={<G><FiresPage /></G>} />
          <Route path="/incendies/:id" element={<G><FiresPage /></G>} />
          <Route path="/admin" element={<G><AdminPage /></G>} />
          <Route path="/risque" element={<G><RiskPage /></G>} />
          <Route path="/consignes" element={<G><NoticesPage /></G>} />
          <Route path="/satellites" element={<G><SatellitePage /></G>} />
          <Route path="/prevention" element={<G><PreventionPage /></G>} />
          <Route path="/previsions" element={<G><ForecastPage /></G>} />
          <Route path="/eclosion" element={<G><OccurrencePage /></G>} />
          <Route path="/suivi" element={<G><SuiviPage /></G>} />
          <Route path="/suivi/:id" element={<G><SuiviPage /></G>} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </Suspense>
  );
}
