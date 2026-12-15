import { astraBotAlgorithm } from './astraBot';
import { astra63BotAlgorithm } from './astra.6.3Bot';
import { basicBotAlgorithm } from './basicBot';
import { carbonBotAlgorithm } from './carbonBot';
import { dsBotAlgorithm } from './dsBot';
import { ds2BotAlgorithm } from './ds2Bot';
import { humanAlgorithm } from './humanController';
import { neonBotAlgorithm } from './neonBot';
import { opusBotAlgorithm } from './opusBot';
import type { TankAlgorithm } from './sdk';
import { solBotAlgorithm } from './solBot';

/**
 * Central Algorithm Registry.
 *
 * To add a new algorithm written by a future model:
 * 1. Create `src/algorithms/<yourAlgo>.ts` implementing `TankAlgorithm` (see `_template.ts`).
 * 2. Import it below and add it to `REGISTERED_ALGORITHMS`.
 */
const REGISTERED_ALGORITHMS: TankAlgorithm[] = [
  opusBotAlgorithm,
  carbonBotAlgorithm,
  neonBotAlgorithm,
  dsBotAlgorithm,
  ds2BotAlgorithm,
  astraBotAlgorithm,
  solBotAlgorithm,
  astra63BotAlgorithm,
  basicBotAlgorithm,
  humanAlgorithm,
];

const registryMap = new Map<string, TankAlgorithm>();
for (const algo of REGISTERED_ALGORITHMS) {
  registryMap.set(algo.meta.id, algo);
}

export function registerAlgorithm(algorithm: TankAlgorithm): void {
  if (!algorithm?.meta?.id) {
    throw new Error('TankAlgorithm must provide a non-empty meta.id');
  }
  registryMap.set(algorithm.meta.id, algorithm);
}

export function getAllAlgorithms(): ReadonlyArray<TankAlgorithm> {
  return Array.from(registryMap.values());
}

export function getAiAlgorithms(): ReadonlyArray<TankAlgorithm> {
  return Array.from(registryMap.values()).filter((a) => !a.meta.isHuman);
}

export function getAlgorithmById(id: string): TankAlgorithm {
  return registryMap.get(id) ?? basicBotAlgorithm;
}
