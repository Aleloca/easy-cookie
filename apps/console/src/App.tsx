import { Navigate, Route, Routes } from 'react-router';
import { AuthProvider, RequireAuth } from './auth';
import { Login } from './screens/Login';
import { OAuthAuthorize } from './screens/OAuthAuthorize';
import { ConnectedApps } from './screens/ConnectedApps';
import { SitesList } from './screens/SitesList';
import { SiteLayout } from './screens/site/SiteLayout';
import { Overview } from './screens/site/Overview';
import { Register } from './screens/site/Register';
import { ConfigEditor } from './screens/site/ConfigEditor';
import { Revisions } from './screens/site/Revisions';
import { Keys } from './screens/site/Keys';
import { Settings } from './screens/site/Settings';
import { Library } from './screens/library/Library';
import { LegalOverview } from './screens/site/legal/LegalOverview';
import { LegalEditor } from './screens/site/legal/LegalEditor';

export function App() {
  return (
    <AuthProvider>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route
          path="/sites"
          element={
            <RequireAuth>
              <SitesList />
            </RequireAuth>
          }
        />
        <Route
          path="/oauth/authorize"
          element={
            <RequireAuth>
              <OAuthAuthorize />
            </RequireAuth>
          }
        />
        <Route
          path="/connected-apps"
          element={
            <RequireAuth>
              <ConnectedApps />
            </RequireAuth>
          }
        />
        <Route
          path="/library/:entryId?"
          element={
            <RequireAuth>
              <Library />
            </RequireAuth>
          }
        />
        <Route
          path="/sites/:siteId"
          element={
            <RequireAuth>
              <SiteLayout />
            </RequireAuth>
          }
        >
          <Route index element={<Overview />} />
          <Route path="consents" element={<Register />} />
          <Route path="config" element={<ConfigEditor />} />
          <Route path="revisions" element={<Revisions />} />
          <Route path="legal" element={<LegalOverview />} />
          <Route path="legal/:kind" element={<LegalEditor />} />
          <Route path="keys" element={<Keys />} />
          <Route path="settings" element={<Settings />} />
        </Route>
        <Route path="*" element={<Navigate to="/sites" replace />} />
      </Routes>
    </AuthProvider>
  );
}
