import { Routes, Route, Navigate } from 'react-router-dom';
import { PortalAuthProvider, usePortalAuth, isAtLeast } from './PortalAuthContext';
import PortalLayout from './PortalLayout';
import PortalLogin from './PortalLogin';
import PortalAcceptInvite from './PortalAcceptInvite';
import PortalDashboard from './pages/PortalDashboard';
import PortalEmployees from './pages/PortalEmployees';
import PortalEmployee from './pages/PortalEmployee';
import PortalAdmin from './pages/PortalAdmin';
import PortalSettings from './pages/PortalSettings';
import PortalReleases from './pages/PortalReleases';
import PortalItGuide from './pages/PortalItGuide';
import PortalProviderUsers from './pages/PortalProviderUsers';
import PortalEmailLog from './pages/PortalEmailLog';
import PortalNotifications from './pages/PortalNotifications';
import PortalAlerts from './pages/PortalAlerts';
import PortalPresence from './pages/PortalPresence';
import PortalReports from './pages/PortalReports';
import PortalHeatmap from './pages/PortalHeatmap';
import PortalExecutive from './pages/PortalExecutive';
import PortalDevices from './pages/PortalDevices';
import PortalTimeTracking from './pages/PortalTimeTracking';

function Loading() {
  return <div className="min-h-screen flex items-center justify-center text-gray-400">Loading…</div>;
}

function RequireAuth({ children, minRole }) {
  const { user, loading } = usePortalAuth();
  if (loading) return <Loading />;
  if (!user) return <Navigate to="/portal/login" replace />;
  if (minRole && !isAtLeast(user.role, minRole)) return <Navigate to="/portal" replace />;
  return children;
}

function Shell() {
  return (
    <Routes>
      <Route path="/portal/login" element={<PortalLogin />} />
      <Route path="/portal/accept-invite" element={<PortalAcceptInvite />} />
      <Route
        path="/portal"
        element={<RequireAuth><PortalLayout><PortalDashboard /></PortalLayout></RequireAuth>}
      />
      <Route
        path="/portal/employees"
        element={<RequireAuth minRole="GROUP_ADMIN"><PortalLayout><PortalEmployees /></PortalLayout></RequireAuth>}
      />
      <Route
        path="/portal/reports"
        element={<RequireAuth minRole="GROUP_ADMIN"><PortalLayout><PortalReports /></PortalLayout></RequireAuth>}
      />
      <Route
        path="/portal/heatmap"
        element={<RequireAuth minRole="GROUP_ADMIN"><PortalLayout><PortalHeatmap /></PortalLayout></RequireAuth>}
      />
      <Route
        path="/portal/executive"
        element={<RequireAuth minRole="MANAGER"><PortalLayout><PortalExecutive /></PortalLayout></RequireAuth>}
      />
      <Route
        path="/portal/team-report"
        element={<RequireAuth minRole="GROUP_ADMIN"><PortalLayout><PortalExecutive forTeam /></PortalLayout></RequireAuth>}
      />
      <Route
        path="/portal/devices"
        element={<RequireAuth minRole="MANAGER"><PortalLayout><PortalDevices /></PortalLayout></RequireAuth>}
      />
      <Route
        path="/portal/time-tracking"
        element={<RequireAuth minRole="GROUP_ADMIN"><PortalLayout><PortalTimeTracking /></PortalLayout></RequireAuth>}
      />
      <Route
        path="/portal/employees/:id"
        element={<RequireAuth><PortalLayout><PortalEmployee /></PortalLayout></RequireAuth>}
      />
      <Route
        path="/portal/admin"
        element={<RequireAuth minRole="ORG_ADMIN"><PortalLayout><PortalAdmin /></PortalLayout></RequireAuth>}
      />
      <Route
        path="/portal/settings"
        element={<RequireAuth minRole="ORG_ADMIN"><PortalLayout><PortalSettings /></PortalLayout></RequireAuth>}
      />
      <Route
        path="/portal/it-guide"
        element={<RequireAuth minRole="ORG_ADMIN"><PortalLayout><PortalItGuide /></PortalLayout></RequireAuth>}
      />
      <Route
        path="/portal/releases"
        element={<RequireAuth minRole="PROVIDER_ADMIN"><PortalLayout><PortalReleases /></PortalLayout></RequireAuth>}
      />
      <Route
        path="/portal/provider-users"
        element={<RequireAuth minRole="PROVIDER_ADMIN"><PortalLayout><PortalProviderUsers /></PortalLayout></RequireAuth>}
      />
      <Route
        path="/portal/email-log"
        element={<RequireAuth minRole="PROVIDER_VIEWER"><PortalLayout><PortalEmailLog /></PortalLayout></RequireAuth>}
      />
      <Route
        path="/portal/notifications"
        element={<RequireAuth minRole="GROUP_ADMIN"><PortalLayout><PortalNotifications /></PortalLayout></RequireAuth>}
      />
      <Route
        path="/portal/alerts"
        element={<RequireAuth minRole="MANAGER"><PortalLayout><PortalAlerts /></PortalLayout></RequireAuth>}
      />
      <Route
        path="/portal/now"
        element={<RequireAuth minRole="GROUP_ADMIN"><PortalLayout><PortalPresence /></PortalLayout></RequireAuth>}
      />
      <Route path="/portal/*" element={<Navigate to="/portal" replace />} />
    </Routes>
  );
}

export default function PortalApp() {
  return (
    <PortalAuthProvider>
      <Shell />
    </PortalAuthProvider>
  );
}
