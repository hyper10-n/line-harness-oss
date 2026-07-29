// =============================================================================
// 志望校選び塾 — 選考フラグ (friend 紐づき。期をまたいで表示する — spec §7.4.3)
// =============================================================================

import { jstNow } from './utils.js';

export type SelectionFlagKindCode = 'caution' | 'priority';

export interface FriendSelectionFlagRow {
  id: string;
  friend_id: string;
  kind: SelectionFlagKindCode;
  reason: string | null;
  actor_staff_id: string | null;
  actor_name: string | null;
  created_at: string;
}

export async function listFriendSelectionFlags(
  db: D1Database,
  friendId: string,
): Promise<FriendSelectionFlagRow[]> {
  const result = await db
    .prepare(`SELECT * FROM friend_selection_flags WHERE friend_id = ? ORDER BY created_at ASC`)
    .bind(friendId)
    .all<FriendSelectionFlagRow>();
  return result.results;
}

/**
 * UNIQUE(friend_id, kind) を使った `INSERT OR IGNORE`。二重付与は既存行の
 * まま (理由の上書きはしない — 最初に記録した経緯を残す)。
 */
export async function addFriendSelectionFlag(
  db: D1Database,
  input: {
    friendId: string;
    kind: SelectionFlagKindCode;
    reason: string | null;
    actorStaffId: string | null;
    actorName: string | null;
  },
): Promise<FriendSelectionFlagRow> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO friend_selection_flags
         (id, friend_id, kind, reason, actor_staff_id, actor_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      input.friendId,
      input.kind,
      input.reason,
      input.actorStaffId,
      input.actorName,
      jstNow(),
    )
    .run();

  return (await db
    .prepare(`SELECT * FROM friend_selection_flags WHERE friend_id = ? AND kind = ?`)
    .bind(input.friendId, input.kind)
    .first<FriendSelectionFlagRow>())!;
}

export async function removeFriendSelectionFlag(
  db: D1Database,
  input: { friendId: string; kind: SelectionFlagKindCode },
): Promise<boolean> {
  const result = await db
    .prepare(`DELETE FROM friend_selection_flags WHERE friend_id = ? AND kind = ?`)
    .bind(input.friendId, input.kind)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}
