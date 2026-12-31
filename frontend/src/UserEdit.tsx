/** An admin editing someone else's name, email, role and password. Users edit their own on the profile page. */
import { useEffect, useState, type FormEvent } from 'react';
import { api, errorMessage } from './api';
import { ROLES } from './access';
import { confirmDialog } from './confirm';
import { Button, Field, Input, Modal, PasswordInput, Select, toast } from './ui';
import type { PublicUser, Role } from './types';

export default function UserEditModal({
  target,
  onClose,
  onSaved
}: {
  /** The user to edit; null keeps the dialog closed. */
  target: PublicUser | null;
  onClose: () => void;
  onSaved?: (user: PublicUser) => void;
}) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('stack_member');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!target) return;
    setName(target.name);
    setEmail(target.email);
    setRole(target.role);
    setPassword('');
    setConfirm('');
    setError('');
  }, [target]);

  if (!target) return null;
  const emailChanged = email.trim().toLowerCase() !== target.email;
  const changed = name.trim() !== target.name || emailChanged || role !== target.role || password.length > 0;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!target) return;
    if (password && password !== confirm) return setError('The new passwords do not match');
    const body: Record<string, string> = {};
    if (name.trim() !== target.name) body.name = name.trim();
    if (emailChanged) body.email = email.trim();
    if (role !== target.role) body.role = role;
    setBusy(true);
    setError('');
    try {
      const r = await api.put<{ user: PublicUser }>(`/api/admin/users/${target.id}`, {
        ...body,
        ...(password ? { password } : {})
      });
      toast(
        password
          ? `Saved ${r.user.name}; they were signed out and sign in with the new password`
          : `Saved ${r.user.name}`,
        'success'
      );
      onSaved?.(r.user);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function resetSignIn() {
    if (!target) return;
    const ok = await confirmDialog({
      title: `Reset 2FA and passkeys for ${target.name || target.email}?`,
      message:
        'Their authenticator app, recovery codes and passkeys stop working and they are signed out everywhere. They can sign in with just their password and set it all up again.',
      confirmLabel: 'Reset'
    });
    if (!ok) return;
    setBusy(true);
    try {
      await api.post(`/api/admin/users/${target.id}/reset-sign-in`);
      toast('2FA and passkeys were reset', 'success');
      onSaved?.(target);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const passkeys = target.passkeys ?? 0;

  return (
    <Modal
      open
      title={`Edit ${target.name || target.email}`}
      onClose={onClose}
      footer={
        <Button type="submit" form="user-edit-form" loading={busy} disabled={!changed}>
          Save
        </Button>
      }
    >
      <form id="user-edit-form" onSubmit={save} className="space-y-3 text-sm">
        <Field label="Name">
          <Input
            required
            maxLength={100}
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full"
            autoComplete="off"
          />
        </Field>
        <Field label="Email">
          <Input
            type="email"
            required
            maxLength={254}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-full"
            autoComplete="off"
          />
        </Field>
        <Field label="Role">
          <Select value={role} onChange={(e) => setRole(e.target.value as Role)} className="w-full">
            {(target.role === 'admin' ? [...ROLES, target.role] : ROLES).map((r) => (
              <option key={r}>{r}</option>
            ))}
          </Select>
        </Field>
        <Field label="New password (min 12, leave empty to keep)">
          <PasswordInput
            minLength={12}
            maxLength={200}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full"
            autoComplete="new-password"
          />
        </Field>
        {password && (
          <Field label="Confirm new password">
            <PasswordInput
              required
              maxLength={200}
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              className="w-full"
              autoComplete="new-password"
            />
          </Field>
        )}
        <p className="text-xs text-slate-500">Setting a new password signs this user out everywhere.</p>
        {(target.two_factor || passkeys > 0) && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-3">
            <span className="text-xs text-slate-400">
              {[target.two_factor && '2FA is on', passkeys > 0 && `${passkeys} passkey${passkeys === 1 ? '' : 's'}`]
                .filter(Boolean)
                .join(' · ')}
            </span>
            <Button type="button" variant="secondary" disabled={busy} onClick={() => void resetSignIn()}>
              Reset
            </Button>
          </div>
        )}
        {error && (
          <div className="rounded-md border border-rose-800 bg-rose-950 px-3 py-2 text-xs text-rose-300">{error}</div>
        )}
      </form>
    </Modal>
  );
}
