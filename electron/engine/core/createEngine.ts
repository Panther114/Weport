import { EngineCore } from './EngineCore'

/** Creates the engine used by the host process and by the replay harness. */
export function createEngine(): EngineCore {
  return new EngineCore()
}
