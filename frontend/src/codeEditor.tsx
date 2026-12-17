/** Editor for compose files and .env, and the view of what changed in them. */
import { lazy, Suspense, useEffect, useState } from 'react';
import { api, errorMessage } from './api';
import { Button, Modal, Spinner } from './ui';
import type { EditorProps, Language } from './codemirror';

const Editor = lazy(() => import('./codemirror').then((m) => ({ default: m.Editor })));
const Diff = lazy(() => import('./codemirror').then((m) => ({ default: m.Diff })));

const FRAME = 'overflow-hidden rounded-md border border-slate-700 bg-slate-950 focus-within:border-cyan-500';

/** `className` sets the height. */
export function CodeEditor({ className = 'h-96', ...props }: EditorProps & { className?: string }) {
  return (
    <div className={`code-editor ${FRAME} ${className}`}>
      <Suspense fallback={<div className="p-3 text-xs text-slate-500">Loading editor…</div>}>
        <Editor {...props} />
      </Suspense>
    </div>
  );
}

export interface StackFiles {
  manifest: string;
  env: string;
}

const same = (a: string, b: string) => a.trimEnd() === b.trimEnd();
const sameFiles = (a: StackFiles, b: StackFiles) => same(a.manifest, b.manifest) && same(a.env, b.env);

/** The files the stack runs with; `saved` if it was never deployed (or that is not known). */
async function loadBaseline(stack: string, saved: StackFiles): Promise<{ files: StackFiles; deployed: boolean }> {
  const { deployed } = await api.get<{ deployed: StackFiles | null }>(`/api/stacks/${stack}/deployed`);
  return deployed ? { files: deployed, deployed: true } : { files: saved, deployed: false };
}

/** Shows what a deploy would change. With `onConfirm`, asks before it and skips itself if nothing changes. */
export function ReviewChanges({
  stack,
  saved,
  edited,
  onClose,
  onConfirm
}: {
  stack: string;
  saved: StackFiles;
  edited: StackFiles;
  onClose: () => void;
  onConfirm?: () => void;
}) {
  const [baseline, setBaseline] = useState<{ files: StackFiles; deployed: boolean } | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let left = false;
    loadBaseline(stack, saved)
      .then((b) => {
        if (left) return;
        if (onConfirm && sameFiles(b.files, edited)) {
          onClose();
          onConfirm();
        } else setBaseline(b);
      })
      .catch((e: unknown) => !left && setError(errorMessage(e)));
    return () => {
      left = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- compares what there was when it was opened
  }, [stack]);

  const parts: { title: string; key: keyof StackFiles; language: Language }[] = [
    { title: 'docker-compose.yml', key: 'manifest', language: 'yaml' },
    { title: '.env', key: 'env', language: 'env' }
  ];
  const changed = baseline ? parts.filter((p) => !same(baseline.files[p.key], edited[p.key])) : [];

  return (
    <Modal
      open
      wide
      title={onConfirm ? 'Deploy these changes?' : 'Changes'}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {onConfirm ? 'Cancel' : 'Close'}
          </Button>
          {onConfirm && (
            <Button
              disabled={!baseline && !error}
              onClick={() => {
                onClose();
                onConfirm();
              }}
            >
              Save & deploy
            </Button>
          )}
        </>
      }
    >
      {error ? (
        <p className="text-sm text-rose-400">The changes could not be shown: {error}</p>
      ) : !baseline ? (
        <Spinner label="Comparing…" />
      ) : (
        <div className="space-y-4 text-sm">
          <p className="text-slate-400">
            {changed.length === 0
              ? `The same files as ${baseline.deployed ? 'in the last deploy' : 'saved'}.`
              : baseline.deployed
                ? 'Compared with the last successful deploy:'
                : 'Compared with what is saved:'}
          </p>
          {changed.map((p) => (
            <section key={p.key}>
              <h4 className="mb-1 text-xs text-slate-400">{p.title}</h4>
              <div className={`code-editor ${FRAME}`}>
                <Suspense fallback={<div className="p-3 text-xs text-slate-500">Loading…</div>}>
                  <Diff before={baseline.files[p.key]} after={edited[p.key]} language={p.language} />
                </Suspense>
              </div>
            </section>
          ))}
        </div>
      )}
    </Modal>
  );
}
