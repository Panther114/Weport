import { LineChart } from 'lucide-react'
import { GlobalAnalytics } from './GlobalAnalytics'
import { GroupAnalytics } from './GroupAnalytics'
import { AnnualReportView } from './AnnualReportView'
import { DualReportView } from './DualReportView'

export type AnalyticsSection = 'global' | 'group' | 'annual' | 'dual'

interface AnalyticsModuleProps {
  section: AnalyticsSection
  onSectionChange: (section: AnalyticsSection) => void
}

export default function AnalyticsModule({ section, onSectionChange }: AnalyticsModuleProps) {
  if (section === 'annual') {
    return <AnnualReportView onClose={() => onSectionChange('global')} />
  }

  if (section === 'dual') {
    return <DualReportView onBack={() => onSectionChange('global')} defaultYear={0} />
  }

  return (
    <div className="v09-page analytics-page">
      <div className="v09-toolbar">
        <div className="v09-toolbar-title">
          <LineChart size={17} />
          <span>{section === 'global' ? '全局分析' : '群聊分析'}</span>
          <span className="v09-sub">{section === 'global' ? '全部私聊会话的确定性统计' : '单群成员与活跃度统计'}</span>
        </div>
        <div className="v09-actions">
          {(['global','group','annual','dual'] as const).map((id,i) => (
            <button type="button" key={id} className="chip analytics-tab" aria-pressed={id === section}
              onClick={() => onSectionChange(id)}>{['全局分析','群聊分析','年度报告','双人报告'][i]}</button>
          ))}
        </div>
      </div>

      {section === 'global' ? (
        <GlobalAnalytics />
      ) : (
        <GroupAnalytics />
      )}
    </div>
  )
}
