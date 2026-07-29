// =============================================================================
// 志望校選び塾 — クラスマスタ
//
// 期のマスタなので画面からは編集しない (screens §3-7)。migration 053 の seed が
// 投入元。充足数・空席・第1希望需要は「どの状態を席として数えるか」の規則
// (juku-state.ts の SEATED_STATUSES) と回答 JSON に依存するため、ここでは
// 集計せず呼び出し側で数える — 集計箇所が 2 つに分かれると、サマリーバーの
// 空席数と配席ボードの n/4 が食い違う。
// =============================================================================

export interface JukuClassRow {
  cohort: string;
  code: string;
  weekday_time: string;
  schedule: string;
  capacity: number;
}

export async function listJukuClasses(
  db: D1Database,
  cohort: string,
): Promise<JukuClassRow[]> {
  const result = await db
    .prepare(`SELECT * FROM juku_classes WHERE cohort = ? ORDER BY code ASC`)
    .bind(cohort)
    .all<JukuClassRow>();
  return result.results;
}
