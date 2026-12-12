import { api, errorMessage } from './api';
import { confirmDialog } from './confirm';
import { toast } from './ui';

/** Asks, then deletes a container. Resolves to whether it is gone. */
export async function deleteContainer(c: {
  id: string;
  name: string;
  running: boolean;
  /** The compose project it belongs to, if any. */
  project?: string | null;
}): Promise<boolean> {
  const ok = await confirmDialog({
    title: `Delete container ${c.name}?`,
    message: `${c.running ? 'It is stopped first. ' : ''}What it stored in its own filesystem or in anonymous volumes is lost; named volumes and folders on the host are kept.${
      c.project ? ` It belongs to the stack ${c.project}, whose next "docker compose up" creates it again.` : ''
    }`,
    confirmLabel: 'Delete container'
  });
  if (!ok) return false;
  try {
    await api.del(`/api/containers/${c.id}`);
    toast(`Deleted ${c.name}`, 'success');
    return true;
  } catch (e) {
    toast(errorMessage(e), 'error');
    return false;
  }
}
