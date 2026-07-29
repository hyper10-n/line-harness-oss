import { Hono } from 'hono';
import {
  getFormById,
  getLineAccountById,
  upsertJukuFormSettings,
  type JukuFormSettingsRow,
} from '@line-crm/db';
import { requireRole } from '../middleware/role-guard.js';
import type { Env } from '../index.js';

// 志望校選び塾 CRM の API。M1 は募集ラウンド設定 (締切の運用操作 + 応募フォーム
// 投入の登録口) のみ。選考・通知・診断の各 API は M2 以降で追加する。
const juku = new Hono<Env>();

function serializeFormSettings(row: JukuFormSettingsRow) {
  return {
    formId: row.form_id,
    lineAccountId: row.line_account_id,
    cohort: row.cohort,
    round: row.round,
    isOpen: Boolean(row.is_open),
  };
}

// PUT /api/juku/form-settings — 募集ラウンド設定の UPSERT
juku.put('/api/juku/form-settings', requireRole('owner', 'admin'), async (c) => {
  try {
    const body = await c.req.json<{
      formId?: string;
      lineAccountId?: string;
      cohort?: string;
      round?: number;
      isOpen?: boolean;
    }>();

    const formId = body.formId?.trim();
    const lineAccountId = body.lineAccountId?.trim();
    const cohort = body.cohort?.trim();
    const round = body.round;

    if (!formId || !lineAccountId || !cohort) {
      return c.json(
        { success: false, error: 'formId, lineAccountId, cohort は必須です' },
        400,
      );
    }
    if (!Number.isInteger(round) || (round as number) < 1) {
      return c.json({ success: false, error: 'round は 1 以上の整数で指定してください' }, 400);
    }
    // 受付の開閉は締切の運用操作そのものなので、既定値で決めない
    if (typeof body.isOpen !== 'boolean') {
      return c.json({ success: false, error: 'isOpen は true / false で指定してください' }, 400);
    }

    const form = await getFormById(c.env.DB, formId);
    if (!form) {
      return c.json({ success: false, error: 'Form not found' }, 404);
    }
    const account = await getLineAccountById(c.env.DB, lineAccountId);
    if (!account) {
      return c.json({ success: false, error: 'LINE account not found' }, 404);
    }

    // 応募が 1 件でもあるフォームで期・ラウンド・OA を変えられないことは
    // upsert の UPDATE 文自体が条件として持つ (件数確認との 2 手にしない)
    const saved = await upsertJukuFormSettings(c.env.DB, {
      formId,
      lineAccountId,
      cohort,
      round: round as number,
      isOpen: body.isOpen,
    });

    if (!saved.ok) {
      return c.json(
        {
          success: false,
          error:
            '応募が既にあるフォームでは 期・ラウンド・配信アカウント を変更できません (受付停止のみ変更可)。期・ラウンドを変えるときは新しいフォームを作成してください',
        },
        400,
      );
    }

    return c.json({ success: true, data: serializeFormSettings(saved.row) });
  } catch (err) {
    // UNIQUE(cohort, round) = 「1 募集ラウンド = 1 フォーム」の DB 保証
    if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
      return c.json(
        { success: false, error: 'この期・ラウンドには既に別のフォームが登録されています' },
        409,
      );
    }
    console.error('PUT /api/juku/form-settings error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

export { juku };
