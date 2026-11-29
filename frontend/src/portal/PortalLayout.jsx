import { useEffect, useState } from 'react';
import portalApi from './portalApi';
import { NavLink, useNavigate } from 'react-router-dom';
import { usePortalAuth, isAtLeast } from './PortalAuthContext';

const PRODUCT_NAME = 'Techlogic Productivity System';

const ROLE_LABEL = {
  PROVIDER_ADMIN: 'Provider Admin',
  PROVIDER_SUPPORT: 'Provider Support',
  PROVIDER_VIEWER: 'Provider (read-only)',
  ORG_ADMIN: 'Admin',
  MANAGER: 'Manager',
  GROUP_ADMIN: 'Department Manager',
  VIEWER: 'Viewer',
};

function NavItem({ to, end, children, badge }) {
  return (
    <NavLink
      to={to}
      end={end}
      className={({ isActive }) =>
        `block rounded-lg px-3 py-2 text-sm font-medium ${
          isActive ? 'bg-teal-600 text-white' : 'text-gray-300 hover:bg-gray-800 hover:text-white'
        }`
      }
    >
      <span className="flex items-center justify-between">
        <span>{children}</span>
        {badge > 0 && <span className="ml-2 rounded-full bg-red-600 px-2 py-0.5 text-xs font-semibold text-white" title="Devices that need attention">{badge}</span>}
      </span>
    </NavLink>
  );
}

export default function PortalLayout({ children }) {
  const { user, org, group, logout } = usePortalAuth();
  const navigate = useNavigate();

  useEffect(() => { document.title = PRODUCT_NAME; }, []);

  // D5: devices needing attention, refreshed every 5 minutes.
  const [attention, setAttention] = useState(0);
  const [openAlerts, setOpenAlerts] = useState(0);
  useEffect(() => {
    if (!isAtLeast(user?.role, 'MANAGER')) return undefined;
    const load = () => {
      portalApi.get('/monitoring/health/summary').then((r) => setAttention(r.data?.needsAttention || 0)).catch(() => {});
      portalApi.get('/monitoring/alerts/count').then((r) => setOpenAlerts(r.data?.open || 0)).catch(() => {}); // E6
    };
    load();
    const t = setInterval(load, 5 * 60 * 1000);
    return () => clearInterval(t);
  }, [user?.role]);

  const doLogout = async () => { await logout(); navigate('/portal/login'); };

  const scopeLabel = group?.name
    ? `${org?.name || ''} · ${group.name}`
    : org?.name || (user?.role === 'PROVIDER_ADMIN' ? 'All organisations' : '');

  return (
    <div className="flex h-screen bg-gray-50 overflow-hidden print:h-auto print:overflow-visible print:block">
      <aside className="w-60 shrink-0 bg-gray-900 flex flex-col print:hidden">
        <div className="px-4 py-5 border-b border-gray-800">
          <div className="text-white font-bold leading-tight">Techlogic</div>
          <div className="text-xs text-gray-400">Productivity System</div>
        </div>
        <nav className="flex-1 p-3 space-y-1">
          <NavItem to="/portal" end>Dashboard</NavItem>
          {isAtLeast(user?.role, 'GROUP_ADMIN') && <NavItem to="/portal/now">Now</NavItem>}
          {isAtLeast(user?.role, 'GROUP_ADMIN') && <NavItem to="/portal/employees">People</NavItem>}
          {isAtLeast(user?.role, 'GROUP_ADMIN') && <NavItem to="/portal/reports">Reports</NavItem>}
          {isAtLeast(user?.role, 'GROUP_ADMIN') && <NavItem to="/portal/heatmap">Heatmap</NavItem>}
          {user?.role === 'GROUP_ADMIN' && <NavItem to="/portal/team-report">Team summary</NavItem>}
          {isAtLeast(user?.role, 'MANAGER') && <NavItem to="/portal/executive">Executive summary</NavItem>}
          {isAtLeast(user?.role, 'GROUP_ADMIN') && <NavItem to="/portal/time-tracking">Time Tracking</NavItem>}
          {isAtLeast(user?.role, 'MANAGER') && <NavItem to="/portal/devices" badge={attention}>Devices</NavItem>}
          {isAtLeast(user?.role, 'MANAGER') && <NavItem to="/portal/alerts" badge={openAlerts}>Alerts</NavItem>}
          {isAtLeast(user?.role, 'ORG_ADMIN') && <NavItem to="/portal/admin">{user?.role === 'PROVIDER_ADMIN' || user?.role === 'PROVIDER_SUPPORT' || user?.role === 'PROVIDER_VIEWER' ? 'Companies' : 'Admin'}</NavItem>}
          {isAtLeast(user?.role, 'ORG_ADMIN') && <NavItem to="/portal/settings">Settings</NavItem>}
          {isAtLeast(user?.role, 'GROUP_ADMIN') && !isAtLeast(user?.role, 'PROVIDER_VIEWER') && <NavItem to="/portal/notifications">Notifications</NavItem>}
          {user?.role === 'PROVIDER_ADMIN' && <NavItem to="/portal/provider-users">Provider users</NavItem>}
          {user?.role === 'PROVIDER_ADMIN' && <NavItem to="/portal/releases">Agent releases</NavItem>}
          {isAtLeast(user?.role, 'PROVIDER_VIEWER') && <NavItem to="/portal/email-log">Email log</NavItem>}
        </nav>
        <div className="p-3 border-t border-gray-800">
          <div className="text-sm text-white truncate">{user?.name}</div>
          <div className="text-xs text-gray-400 mb-2">{ROLE_LABEL[user?.role] || user?.role}</div>
          <button onClick={doLogout} className="w-full rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-200 text-sm py-1.5">
            Sign out
          </button>
        </div>
      </aside>

      <div className="flex flex-col flex-1 min-w-0 print:block">
        <header className="h-14 shrink-0 bg-white border-b border-gray-200 flex items-center justify-between px-6 print:hidden">
          <div className="text-sm text-gray-500">{scopeLabel}</div>
        </header>
        <main className="flex-1 overflow-y-auto p-6 print:overflow-visible print:p-0">{children}</main>
      </div>
    </div>
  );
}
