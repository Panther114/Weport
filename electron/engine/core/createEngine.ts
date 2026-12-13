import { LookupsDomain } from '../domains/lookups'
import { MediaDomain } from '../domains/media'
import { MessagesDomain } from '../domains/messages'
import { WritesDomain } from '../domains/writes'
import { ContactsDomain } from '../domains/contacts'
import { SnapshotsDomain } from '../domains/snapshots'
import { ReportsDomain } from '../domains/reports'
import { SearchDomain } from '../domains/search'
import { MonitorDomain } from '../domains/monitor'
import { EngineCore } from './EngineCore'

/**
 * Creates the engine used by the host process and by the replay harness.
 *
 * Domains are registered here. Domains that read message tables receive the
 * shared `MessageTables` helper (`messages.tables`) so table lookups and
 * sender-id caches exist once per account.
 */
export function createEngine(): EngineCore {
  const engine = new EngineCore()
  const messages = new MessagesDomain(engine.context)
  engine.register(messages)
  engine.register(new WritesDomain(engine.context, messages.tables))
  engine.register(new ContactsDomain(engine.context))
  engine.register(new SnapshotsDomain(engine.context))
  engine.register(new LookupsDomain(engine.context, messages.tables))
  engine.register(new MediaDomain(engine.context, messages.tables))
  engine.register(new ReportsDomain(engine.context, messages.tables))
  engine.register(new SearchDomain(engine.context))
  engine.register(new MonitorDomain(engine.context, messages.tables))
  return engine
}
