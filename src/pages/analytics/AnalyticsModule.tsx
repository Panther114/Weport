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

const SECTIONS: Array<{ id: AnalyticsSection; label: string; hint: string }> = [
  { id: 'global', label: '全局分析', hint: '全部私聊的消息统计' },
  { id: 'group', label: '群聊分析', hint: '单个群聊的成员与活跃时间' },
  { id: 'annual', label: '年度报告', hint: '一年聊天的回顾，可导出为图片' },
  { id: 'dual', label: '双人报告', hint: '你与一位好友的聊天回顾' },
]

export default function AnalyticsModule({ section, onSectionChange }: AnalyticsModuleProps) {
  const active = SECTIONS.find((item) => item.id === section) ?? SECTIONS[0]
  return (
    <div className="v09-page analytics-page">
      <div className="v09-toolbar">
        <div className="v09-toolbar-title">
          <LineChart size={17} />
          <span>{active.label}</span>
          <span className="v09-sub">{active.hint}</span>
        </div>
        <div className="v09-actions">
          {SECTIONS.map((item) => (
            <button type="button" key={item.id} className="chip analytics-tab" aria-pressed={item.id === section}
              onClick={() => onSectionChange(item.id)}>{item.label}</button>
          ))}
        </div>
      </div>

      {section === 'global' && <GlobalAnalytics />}
      {section === 'group' && <GroupAnalytics />}
      {section === 'annual' && <AnnualReportView />}
      {section === 'dual' && <DualReportView />}
    </div>
  )
}
