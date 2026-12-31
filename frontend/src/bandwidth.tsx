import { useEffect, useState, type FormEvent } from 'react';
import { api, errorMessage } from './api';
import { Badge, Button, Card, Field, Input, Spinner, toast, type Tone } from './ui';
import type { BandwidthRates, ContainerBandwidth, StackBandwidth } from './types';

const HINT = 'Only internet traffic is limited; traffic to other containers and your LAN stays at full speed.';

export const fmtRate = (v: number | null) => (v === null ? 'unlimited' : `${v} Mbit/s`);
const fmtRates = (r: BandwidthRates) => `${fmtRate(r.downMbit)} down · ${fmtRate(r.upMbit)} up`;

const toField = (v: number | null | undefined) => (v === null || v === undefined ? '' : String(v));

function parseField(v: string): number | null | 'invalid' {
  const t = v.trim().replace(',', '.');
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : 'invalid';
}

/** The download / upload inputs; empty means unlimited. */
function RatesFields({
  down,
  up,
  onDown,
  onUp,
  disabled = false
}: {
  down: string;
  up: string;
  onDown: (v: string) => void;
  onUp: (v: string) => void;
  disabled?: boolean;
}) {
  return (
    <>
      <Field label="Download (Mbit/s)">
        <Input
          inputMode="decimal"
          value={down}
          onChange={(e) => onDown(e.target.value)}
          placeholder="unlimited"
          disabled={disabled}
          className="w-36"
        />
      </Field>
      <Field label="Upload (Mbit/s)">
        <Input
          inputMode="decimal"
          value={up}
          onChange={(e) => onUp(e.target.value)}
          placeholder="unlimited"
          disabled={disabled}
          className="w-36"
        />
      </Field>
    </>
  );
}

const INVALID_MESSAGE = 'Enter a positive number of Mbit/s, or leave the field empty for unlimited';

/** The fields as rates, or null (after saying why) if one is not a number. */
function parseRates(down: string, up: string): BandwidthRates | null {
  const d = parseField(down);
  const u = parseField(up);
  if (d === 'invalid' || u === 'invalid') {
    toast(INVALID_MESSAGE, 'error');
    return null;
  }
  return { downMbit: d, upMbit: u };
}

/** Download / upload inputs with Save and Remove, for a page with no other save button. */
function RatesForm({
  initial,
  canManage,
  onSave
}: {
  initial: BandwidthRates | null;
  canManage: boolean;
  onSave: (rates: BandwidthRates) => Promise<void>;
}) {
  const [down, setDown] = useState(toField(initial?.downMbit));
  const [up, setUp] = useState(toField(initial?.upMbit));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setDown(toField(initial?.downMbit));
    setUp(toField(initial?.upMbit));
  }, [initial?.downMbit, initial?.upMbit]);

  async function save(rates: BandwidthRates) {
    setBusy(true);
    try {
      await onSave(rates);
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const rates = parseRates(down, up);
    if (rates) void save(rates);
  }

  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
      <RatesFields down={down} up={up} onDown={setDown} onUp={setUp} disabled={!canManage} />
      {canManage && (
        <div className="flex gap-2">
          <Button type="submit" loading={busy}>
            Save
          </Button>
          {initial && (
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => void save({ downMbit: null, upMbit: null })}
            >
              Remove
            </Button>
          )}
        </div>
      )}
    </form>
  );
}

const STATUS_TONE: Record<string, Tone> = { applied: 'green', skipped: 'amber', error: 'rose', removed: 'slate' };

export function ContainerBandwidthCard({ id, canManage }: { id: string; canManage: boolean }) {
  const [info, setInfo] = useState<ContainerBandwidth | null>(null);

  useEffect(() => {
    api
      .get<ContainerBandwidth>(`/api/containers/${id}/bandwidth`)
      .then(setInfo)
      .catch((e) => toast(errorMessage(e), 'error'));
  }, [id]);

  async function save(rates: BandwidthRates) {
    const next = await api.put<ContainerBandwidth>(`/api/containers/${id}/bandwidth`, rates);
    setInfo(next);
    if (next.status?.state === 'error') toast(`Limit saved, but applying it failed: ${next.status.message}`, 'error');
    else
      toast(
        rates.downMbit === null && rates.upMbit === null ? 'Bandwidth limit removed' : 'Bandwidth limit saved',
        'success'
      );
  }

  const status = info?.status;
  return (
    <Card
      title="Bandwidth limit"
      action={status ? <Badge tone={STATUS_TONE[status.state] ?? 'slate'}>{status.state}</Badge> : undefined}
    >
      {!info ? (
        <Spinner />
      ) : info.skipReason ? (
        <p className="text-sm text-slate-500">This container can't be limited: it {info.skipReason}.</p>
      ) : (
        <div className="space-y-3 text-sm">
          <RatesForm initial={info.own} canManage={canManage} onSave={save} />
          {!info.own && info.stackDefault && (
            <p className="text-xs text-cyan-300">
              Inherited from stack <span className="font-mono">{info.stack}</span>: {fmtRates(info.stackDefault)}. A
              value set here overrides it.
            </p>
          )}
          {status && status.state !== 'applied' && (
            <p className="break-words text-xs text-slate-400">{status.message}</p>
          )}
          <p className="text-xs text-slate-500">{HINT}</p>
        </div>
      )}
    </Card>
  );
}

/**
 * A stack's default limit, edited as part of its "Compose & env" page: the page's one Save button saves it
 * along with the compose file and .env (see `save`).
 *
 * @param enabled whether the user may manage the stack; the server tells nobody else the limit
 */
export function useStackBandwidth(name: string, enabled: boolean) {
  const [info, setInfo] = useState<StackBandwidth | null>(null);
  const [down, setDown] = useState('');
  const [up, setUp] = useState('');

  useEffect(() => {
    if (!enabled) return;
    api
      .get<StackBandwidth>(`/api/stacks/${name}/bandwidth`)
      .then((next) => {
        setInfo(next);
        setDown(toField(next.limit?.downMbit));
        setUp(toField(next.limit?.upMbit));
      })
      .catch((e) => toast(errorMessage(e), 'error'));
  }, [name, enabled]);

  const dirty = !!info && (down.trim() !== toField(info.limit?.downMbit) || up.trim() !== toField(info.limit?.upMbit));

  return {
    info,
    down,
    up,
    setDown,
    setUp,
    dirty,
    /** Whether the fields hold valid numbers (says why not). */
    validate: () => !dirty || parseRates(down, up) !== null,
    /** Saves the limit if it changed; throws if that fails. */
    async save(): Promise<void> {
      if (!dirty) return;
      const rates = parseRates(down, up);
      if (!rates) throw new Error(INVALID_MESSAGE);
      const next = await api.put<StackBandwidth>(`/api/stacks/${name}/bandwidth`, rates);
      setInfo(next);
      setDown(toField(next.limit?.downMbit));
      setUp(toField(next.limit?.upMbit));
    }
  };
}

export type StackBandwidthState = ReturnType<typeof useStackBandwidth>;

export function StackBandwidthCard({ state }: { state: StackBandwidthState }) {
  return (
    <Card title="Default bandwidth limit (per container)">
      {!state.info ? (
        <Spinner />
      ) : (
        <div className="space-y-3 text-sm">
          <div className="flex flex-wrap items-end gap-3">
            <RatesFields down={state.down} up={state.up} onDown={state.setDown} onUp={state.setUp} />
          </div>
          <p className="text-xs text-slate-500">
            Applies to each container of this stack that has no limit of its own. Leave both fields empty for no limit.{' '}
            {HINT}
          </p>
        </div>
      )}
    </Card>
  );
}
