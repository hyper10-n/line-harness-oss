'use client'

import type { JukuDashboardSession } from '@line-crm/shared'
import { formatRate } from './dashboard-logic'

/**
 * 説明会セッション別テーブル (Phase 1 §6-1 4)。maginavi の集計シートと同じ粒度で、
 * 突合検証にも使う。1 人 1 分類 (参加 > 申込 > キャンセル) はサーバーで畳んである。
 */
export default function SeminarSessionTable({
  sessions,
}: {
  sessions: JukuDashboardSession[]
}) {
  return (
    <section className="bg-white border border-gray-200 rounded-lg p-4">
      <h2 className="text-sm font-bold text-gray-900">説明会セッション別</h2>
      {sessions.length === 0 ? (
        <p className="mt-2 text-xs text-gray-400">この期の説明会データはまだありません</p>
      ) : (
        <div className="mt-2 overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-gray-500 border-b border-gray-200">
                <th className="text-left font-medium py-1.5 pr-3">開催日</th>
                <th className="text-right font-medium py-1.5 px-3">申込</th>
                <th className="text-right font-medium py-1.5 px-3">参加</th>
                <th className="text-right font-medium py-1.5 px-3">キャンセル</th>
                <th className="text-right font-medium py-1.5 pl-3">参加率</th>
              </tr>
            </thead>
            <tbody>
              {sessions.map((session) => (
                <tr key={session.sessionId} className="border-b border-gray-100">
                  <td className="py-1.5 pr-3 text-gray-800">{session.sessionDate}</td>
                  <td className="py-1.5 px-3 text-right tabular-nums">
                    {session.registeredOnly + session.attended}
                  </td>
                  <td className="py-1.5 px-3 text-right tabular-nums">{session.attended}</td>
                  <td className="py-1.5 px-3 text-right tabular-nums text-gray-500">
                    {session.cancelled}
                  </td>
                  <td className="py-1.5 pl-3 text-right tabular-nums">
                    {formatRate(session.attendanceRate)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="mt-2 text-[10px] text-gray-400 leading-relaxed">
        「申込」はそのセッションの申込者（参加した人を含む）。参加率の分母は申込者で、0 人のときは「—」を出します。
      </p>
    </section>
  )
}
