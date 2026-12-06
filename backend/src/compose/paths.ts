import path from 'node:path';
import { config } from '../config';

/** DOCKER_CONFIG for compose runs: registry logins Docker Web UI manages (see syncDockerConfig). */
export const dockerConfigDir = path.join(config.dataDir, 'docker-config');
