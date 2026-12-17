import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, errorMessage } from '../api';
import { CodeEditor } from '../codeEditor';
import { Button, Modal, Spinner, toast } from '../ui';

interface ImportPreview {
  name: string;
  composeYaml: string;
  env: string;
  source: 'file' | 'generated';
  sourcePath: string | null;
  warnings: string[];
  blockers: string[];
}

/**
 * Turns a stack started outside Docker Web UI (terminal, Portainer, …) into a managed stack. Shows the
 * compose file and .env the server found or generated, editable, before anything is created.
 */
export default function ImportStackModal({
  name,
  open,
  onClose
}: {
  name: string;
  open: boolean;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [error, setError] = useState('');
  const [yaml, setYaml] = useState('');
  const [env, setEnv] = useState('');
  const [trusted, setTrusted] = useState(false);
  const [allowBuild, setAllowBuild] = useState(false);
  const [deploy, setDeploy] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setPreview(null);
    setError('');
    api
      .get<ImportPreview>(`/api/external-stacks/${encodeURIComponent(name)}/import`)
      .then((p) => {
        setPreview(p);
        setYaml(p.composeYaml);
        setEnv(p.env);
        // Suggest the flags the warnings call for; the admin still decides.
        setTrusted(p.warnings.some((w) => w.includes("'Trusted'")));
        setAllowBuild(p.warnings.some((w) => w.includes("'Allow build'")));
      })
      .catch((e: unknown) => setError(errorMessage(e)));
  }, [open, name]);

  async function submit() {
    setBusy(true);
    try {
      await api.post(`/api/external-stacks/${encodeURIComponent(name)}/import`, {
        composeYaml: yaml,
        env,
        trusted,
        allowBuild,
        deploy
      });
      toast(deploy ? `Imported ${name}; deploying` : `Imported ${name}`, 'success');
      navigate(`/stacks/${encodeURIComponent(name)}`);
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  const blocked = !preview || preview.blockers.length > 0;
  return (
    <Modal
      open={open}
      wide
      title={`Import ${name} into Docker Web UI`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => void submit()} loading={busy} disabled={blocked || !yaml.trim()}>
            Import stack
          </Button>
        </>
      }
    >
      {error ? (
        <p className="text-sm text-rose-400">{error}</p>
      ) : !preview ? (
        <Spinner label="Reading the stack…" />
      ) : (
        <div className="space-y-4 text-sm">
          <p className="text-slate-400">
            The stack becomes a managed stack with the same name, so Docker Web UI takes over its containers, volumes
            and networks. Its compose file{' '}
            {preview.source === 'file' ? (
              <>
                was read from <code className="text-slate-300">{preview.sourcePath}</code>
              </>
            ) : (
              <>was generated from the running containers</>
            )}
            ; check and edit it before importing.
          </p>

          {preview.blockers.map((b) => (
            <p key={b} className="rounded-md border border-rose-800 bg-rose-950/40 px-3 py-2 text-rose-300">
              {b}
            </p>
          ))}
          {preview.warnings.length > 0 && (
            <ul className="list-disc space-y-1 rounded-md border border-amber-800/60 bg-amber-950/30 py-2 pl-7 pr-3 text-amber-200">
              {preview.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}

          <div>
            <div className="mb-1 text-xs text-slate-400">docker-compose.yml</div>
            <CodeEditor value={yaml} onChange={setYaml} language="yaml" label="docker-compose.yml" className="h-72" />
          </div>
          <div>
            <div className="mb-1 text-xs text-slate-400">.env (stored encrypted)</div>
            <CodeEditor value={env} onChange={setEnv} language="env" label=".env" className="h-32" />
          </div>

          <div className="space-y-2">
            <Check checked={trusted} onChange={setTrusted}>
              <b>Trusted</b>: skip the safe-compose checks (needed for host paths, privileged mode and the like)
            </Check>
            <Check checked={allowBuild} onChange={setAllowBuild}>
              <b>Allow build</b>: let deploys build images from a <code>build:</code> section
            </Check>
            <Check checked={deploy} onChange={setDeploy}>
              <b>Deploy now</b>: run the stack with this compose file right away. Containers whose configuration differs
              from it are recreated; their volumes are kept. Otherwise they keep running as they are until the next
              deploy.
            </Check>
          </div>
        </div>
      )}
    </Modal>
  );
}

function Check({
  checked,
  onChange,
  children
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-2 text-slate-300">
      <input
        type="checkbox"
        className="mt-0.5 accent-cyan-500"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span>{children}</span>
    </label>
  );
}
