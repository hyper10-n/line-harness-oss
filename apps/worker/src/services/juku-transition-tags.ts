/**
 * 遷移バッチに同梱する段タグの事前解決と完遂 (集客ファネル実装要件定義書 §5.3)。
 *
 * routes/juku.ts のローカル関数だったものを、決済の後続作用 (payment-effects) と
 * 自動辞退 (payment-expiry) からも呼べるように切り出したもの。挙動は変えていない —
 * 遷移経路が違っても「同じバッチで pending を作り、コミット後に完遂する」規則を
 * 1 か所に置かないと、経路ごとにタグの付き方がずれる。
 */

import { ensureTagByName } from '@line-crm/db';
import { attachFunnelTag, jukuStatusTagName } from './juku-funnel-tags.js';
import type { ImmediatePushContext } from './immediate-first-step.js';
import type { JukuApplicationStatus } from '@line-crm/shared';

export const FUNNEL_TAG_WARNING = 'タグの付与が完了していません。次回の自動修復で補われます';

export interface TransitionTagEffect {
  friendId: string;
  tagId: string;
}

/**
 * 遷移先の段タグを事前解決する。**friend 未紐づけの応募では null** —
 * 経験の記録は同バッチの activity_log が担い、後日の紐づけ時に遡及付与される。
 *
 * tags テーブルへの書き込みが失敗しても遷移自体は通す (タグは自己修復が
 * activity_log の履歴から復元できる)。
 */
export async function resolveTransitionTagEffect(
  db: D1Database,
  application: { cohort: string; friend_id: string | null },
  toStatus: JukuApplicationStatus,
): Promise<{ effect: TransitionTagEffect | null; warnings: string[] }> {
  const friendId = application.friend_id;
  if (!friendId) return { effect: null, warnings: [] };

  const name = jukuStatusTagName(application.cohort, toStatus);
  if (!name) return { effect: null, warnings: [] };

  try {
    return { effect: { friendId, tagId: await ensureTagByName(db, name) }, warnings: [] };
  } catch (err) {
    console.error('juku transition tag resolve error:', err);
    return { effect: null, warnings: [FUNNEL_TAG_WARNING] };
  }
}

/**
 * 遷移バッチのコミット後にタグを完遂する。失敗しても 500 にしない — 遷移本体は
 * コミット済みで、再試行は競合を招くだけ (完遂は pending + 自己修復が保証する)。
 */
export async function completeTransitionTag(
  db: D1Database,
  effect: TransitionTagEffect | null,
  tagPendingClaimed: boolean,
  push: ImmediatePushContext,
): Promise<string[]> {
  if (!effect) return [];

  try {
    await attachFunnelTag(db, effect.friendId, effect.tagId, {
      // バッチが先に pending を作るので、この区別をしないと常に
      // existedBefore=true 判定になり、既存タグへの再遷移が pending を残す
      claimed: { existedBefore: !tagPendingClaimed },
      push,
    });
    return [];
  } catch (err) {
    console.error('juku transition tag attach error:', err);
    return [FUNNEL_TAG_WARNING];
  }
}
