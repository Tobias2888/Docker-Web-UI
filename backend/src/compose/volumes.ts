/**
 * The volumes of a compose project, found by the labels compose puts on the volumes it creates rather than
 * through the project's containers: after `compose down` the containers are gone but the volumes stay, and
 * that is exactly when they can be backed up.
 */
import type Docker from 'dockerode';
import { PROJECT_LABEL } from '../auth/scope';
import { ACTIVE_STATES, containerLabel, usesVolume } from '../dockerclient/volumeArchive';

const VOLUME_KEY_LABEL = 'com.docker.compose.volume';

export interface StackVolume {
  name: string;
  /** The volume's key in the compose file (`pgdata`), if compose created it. */
  key: string | null;
  /** Not created by the project: declared `external` (or found only through a container's mount). */
  external: boolean;
  driver: string;
  size: number;
  /** The project's containers that mount it, in any state. */
  containers: Array<{ id: string; name: string; state: string }>;
  /** Containers on the host that use it and may be writing to it; export and import are refused then. */
  activeUsers: string[];
}

interface DfVolume {
  Name: string;
  UsageData?: { Size?: number };
}

/**
 * @param manifestVolumes volumes the compose file declares as external or by explicit name (compose does not
 *   label those); listed if they exist on the host.
 * @param showForeignNames whether names of containers outside the project may be shown (global roles);
 *   otherwise they appear as "another container".
 */
export async function stackVolumes(
  docker: Docker,
  project: string,
  opts: { manifestVolumes?: string[]; showForeignNames: boolean }
): Promise<StackVolume[]> {
  const [volumeList, containers, df] = await Promise.all([
    docker.listVolumes(),
    docker.listContainers({ all: true }),
    docker.df() as Promise<{ Volumes?: DfVolume[] }>
  ]);
  const all = new Map((volumeList.Volumes ?? []).map((v) => [v.Name, v]));
  const own = containers.filter((c) => c.Labels?.[PROJECT_LABEL] === project);

  const names = new Set<string>();
  for (const v of all.values()) if (v.Labels?.[PROJECT_LABEL] === project) names.add(v.Name);
  for (const n of opts.manifestVolumes ?? []) if (all.has(n)) names.add(n);
  for (const c of own)
    for (const m of c.Mounts ?? []) if (m.Type === 'volume' && m.Name && all.has(m.Name)) names.add(m.Name);

  const sizes = new Map((df.Volumes ?? []).map((v) => [v.Name, Math.max(v.UsageData?.Size ?? 0, 0)]));
  return [...names]
    .map((name) => {
      const v = all.get(name)!;
      const labelled = v.Labels?.[PROJECT_LABEL] === project;
      return {
        name,
        key: labelled ? (v.Labels?.[VOLUME_KEY_LABEL] ?? null) : null,
        external: !labelled,
        driver: v.Driver,
        size: sizes.get(name) ?? 0,
        containers: own
          .filter((c) => usesVolume(c, name))
          .map((c) => ({ id: c.Id.slice(0, 12), name: containerLabel(c), state: c.State })),
        activeUsers: containers
          .filter((c) => ACTIVE_STATES.includes(c.State) && usesVolume(c, name))
          .map((c) =>
            opts.showForeignNames || c.Labels?.[PROJECT_LABEL] === project ? containerLabel(c) : 'another container'
          )
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
