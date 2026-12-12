import { Routes, Route } from 'react-router-dom';
import { useAuth } from './auth';
import AuthGate from './AuthGate';
import Layout from './Layout';
import Dashboard from './pages/Dashboard';
import Stacks from './pages/Stacks';
import StackDetail from './pages/StackDetail';
import ExternalStackDetail from './pages/ExternalStackDetail';
import Containers from './pages/Containers';
import ContainerDetail from './pages/ContainerDetail';
import Images from './pages/Images';
import Volumes from './pages/Volumes';
import VolumeExplorer from './pages/VolumeExplorer';
import Networks from './pages/Networks';
import Registries from './pages/Registries';
import Webhooks from './pages/Webhooks';
import Admin from './pages/Admin';
import AiAgents from './pages/AiAgents';
import System from './pages/System';
import Activity from './pages/Activity';
import Profile from './pages/Profile';
import Environments from './pages/Environments';
import { ErrorBoundary } from './ErrorBoundary';
import { OpsProvider } from './ops';
import { ConfirmHost } from './confirm';

export default function App() {
  const { user, loading } = useAuth();

  if (loading) return <div className="flex h-full items-center justify-center text-slate-500">Loading…</div>;

  if (!user) return <AuthGate />;

  return (
    <ErrorBoundary>
      <OpsProvider>
        <Routes>
          <Route element={<Layout />}>
            <Route path="/" element={<Dashboard />} />
            <Route path="/stacks" element={<Stacks />} />
            <Route path="/stacks/external/:name" element={<ExternalStackDetail />} />
            <Route path="/stacks/:name" element={<StackDetail />} />
            <Route path="/containers" element={<Containers />} />
            <Route path="/containers/:id" element={<ContainerDetail />} />
            <Route path="/images" element={<Images />} />
            <Route path="/volumes" element={<Volumes />} />
            <Route path="/volumes/:name/files" element={<VolumeExplorer />} />
            <Route path="/networks" element={<Networks />} />
            <Route path="/system" element={<System />} />
            <Route path="/registries" element={<Registries />} />
            <Route path="/webhooks" element={<Webhooks />} />
            <Route path="/activity" element={<Activity />} />
            <Route path="/servers" element={<Environments />} />
            <Route path="/admin" element={<Admin />} />
            <Route path="/agents" element={<AiAgents />} />
            <Route path="/profile" element={<Profile />} />
            <Route path="*" element={<Dashboard />} />
          </Route>
        </Routes>
        <ConfirmHost />
      </OpsProvider>
    </ErrorBoundary>
  );
}
