import { MessagesDomain } from '../domains/messages'
import { EngineCore } from './EngineCore'

/** Creates the engine used by the host process and by the replay harness. */
export function createEngine(): EngineCore {
  const engine = new EngineCore()
  engine.register(new MessagesDomain(engine.context))
  return engine
}
