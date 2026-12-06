/**
 * Editing a user's name, email and password: an admin editing someone else (no current password needed), or
 * any user editing their own account (changing email or password asks for the current password).
 */
import { useEffect, useState, type FormEvent } from 'react';
import { api, errorMessage } from './api';
import { useAuth } from './auth';
import { Button, Field, Input, Modal, PasswordInput, toast } from './ui';
import type { PublicUser } from './types';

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
  const { user: me, refresh } = useAuth();
  const self = !!target && target.id === me?.id;
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [current, setCurrent] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!target) return;
    setName(target.name);
    setEmail(target.email);
    setPassword('');
    setConfirm('');
    setCurrent('');
    setError('');
  }, [target]);

  if (!target) return null;
  const emailChanged = email.trim().toLowerCase() !== target.email;
  const needsCurrent = self && (emailChanged || password.length > 0);
  const changed = name.trim() !== target.name || emailChanged || password.length > 0;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!target) return;
    if (password && password !== confirm) return setError('The new passwords do not match');
    if (needsCurrent && !current) return setError('Enter your current password to change email or password');
    const body: Record<string, string> = {};
    if (name.trim() !== target.name) body.name = name.trim();
    if (emailChanged) body.email = email.trim();
    setBusy(true);
    setError('');
    try {
      const r = self
        ? await api.put<{ user: PublicUser }>('/api/auth/profile', {
            ...body,
            ...(password ? { newPassword: password } : {}),
            ...(needsCurrent ? { currentPassword: current } : {})
          })
        : await api.put<{ user: PublicUser }>(`/api/admin/users/${target.id}`, {
            ...body,
            ...(password ? { password } : {})
          });
      if (self) await refresh();
      toast(
        self
          ? 'Profile saved'
          : password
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

  return (
    <Modal
      open
      title={self ? 'Your profile' : `Edit ${target.name || target.email}`}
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
            autoComplete={self ? 'name' : 'off'}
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
            autoComplete={self ? 'email' : 'off'}
          />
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
        {needsCurrent && (
          <Field label="Current password">
            <PasswordInput
              required
              maxLength={200}
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
              className="w-full"
              autoComplete="current-password"
            />
          </Field>
        )}
        <p className="text-xs text-slate-500">
          {self
            ? 'Changing your password signs you out on every other device.'
            : 'Setting a new password signs this user out everywhere.'}
        </p>
        {error && (
          <div className="rounded-md border border-rose-800 bg-rose-950 px-3 py-2 text-xs text-rose-300">{error}</div>
        )}
      </form>
    </Modal>
  );
}
