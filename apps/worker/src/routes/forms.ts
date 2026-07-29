import { Hono } from 'hono';
import type { Context } from 'hono';
import {
  getForms,
  getFormsWithStats,
  getFormById,
  createForm,
  updateForm,
  deleteForm,
  getFormSubmissions,
  createFormSubmission,
  getFormSubmissionByIdempotencyKey,
  jstNow,
} from '@line-crm/db';
import { getFriendByLineUserId, getFriendById } from '@line-crm/db';
import { enrollFriendInScenario } from '@line-crm/db';
import {
  attachSubmissionToJukuIdempotencyKey,
  claimJukuIdempotencyKey,
  fillJukuIdempotencyLineUserId,
  getJukuFormDraft,
  getJukuFormSettings,
  getJukuFriendByLineUserId,
  getJukuIdempotencyKey,
  isJukuIdempotencyClaimCompatible,
  saveJukuIdempotencyResponse,
  upsertJukuFormDraft,
} from '@line-crm/db';
import { attachTagAndFireSideEffects } from '../services/friend-tag-attach.js';
import { resolveStaffAuth } from '../middleware/auth.js';
import { requireRole } from '../middleware/role-guard.js';
import { verifyCallerLineUserId } from '../services/liff-auth.js';
import { validateJukuSubmission, type JukuFormField } from '../services/juku-validation.js';
import { runJukuIntake } from '../services/juku-intake.js';
import type {
  Form as DbForm,
  FormSubmission as DbFormSubmission,
  FormUsedByAccount,
  JukuFormSettingsRow,
} from '@line-crm/db';
import type { Env } from '../index.js';

const forms = new Hono<Env>();

/** 先行リクエストが死んだとみなすまでの claim の猶予 */
const STALE_CLAIM_MS = 60_000;

const CLOSED_FORM_MESSAGE = '応募の受付は終了しました。';

function serializeForm(
  row: DbForm,
  extra?: { lastSubmittedAt?: string | null; usedByAccounts?: FormUsedByAccount[] },
) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    fields: JSON.parse(row.fields || '[]') as unknown[],
    onSubmitTagId: row.on_submit_tag_id,
    onSubmitScenarioId: row.on_submit_scenario_id,
    onSubmitMessageType: row.on_submit_message_type,
    onSubmitMessageContent: row.on_submit_message_content,
    onSubmitWebhookUrl: row.on_submit_webhook_url,
    onSubmitWebhookHeaders: row.on_submit_webhook_headers,
    onSubmitWebhookFailMessage: row.on_submit_webhook_fail_message,
    saveToMetadata: Boolean(row.save_to_metadata),
    isActive: Boolean(row.is_active),
    submitCount: row.submit_count,
    ogTitle: row.og_title,
    ogDescription: row.og_description,
    ogImageUrl: row.og_image_url,
    disableRewardResolution: Boolean(row.disable_reward_resolution),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastSubmittedAt: extra?.lastSubmittedAt ?? null,
    usedByAccounts: extra?.usedByAccounts ?? [],
  };
}

// 公開 GET (/api/forms/:id、LIFF が無認証で取得) 用の絞った形。
// webhook 設定は 2 系統で秘匿要件が正反対になる:
//  - GAS 等の一般 webhook: URL のパスが実質の認証情報 (deploy id)、ヘッダは
//    API キー → origin に落とし、ヘッダは返さない
//  - X Harness engagement gate: クライアントが URL パスから gate ID を抽出し
//    ブラウザから直接 fetch する既存設計のため、URL とヘッダをそのまま返す
//    (この 2 値は設計上ブラウザに渡る前提の情報。サーバ経由のプロキシ化と
//    _skipWebhook のサーバ側検証は別課題として扱う)
// 認証済み呼び出しにはハンドラ側で serializeForm (全フィールド) が返る
const ENGAGEMENT_GATE_PATH = /\/engagement-gates\/[^/]+\/verify/;

// gate 判定はパス一致だけだと偽装できる (別ホストの URL に
// /engagement-gates/../verify を含めるだけでヘッダが公開される) ため、
// 設定済みの X_HARNESS_URL と origin が完全一致する場合のみ gate 扱いにする。
// hostname 比較ではスキーム違い (http://) やポート違い (:8443) が素通りする。
// X_HARNESS_URL 未設定の環境では gate 機能自体が構成されていないので常に false
function isEngagementGateUrl(rawUrl: string | null, xHarnessUrl?: string): boolean {
  if (!rawUrl || !xHarnessUrl) return false;
  if (!ENGAGEMENT_GATE_PATH.test(rawUrl)) return false;
  try {
    return new URL(rawUrl).origin === new URL(xHarnessUrl).origin;
  } catch {
    return false;
  }
}

// jukuSettings は juku_form_settings に登録があるフォームでだけ渡す。
// 未登録フォームの応答に isOpen を生やさない (公開ペイロードの後方互換)
function serializePublicForm(
  row: DbForm,
  xHarnessUrl?: string,
  jukuSettings?: JukuFormSettingsRow | null,
) {
  const rawUrl = row.on_submit_webhook_url;
  const isGate = isEngagementGateUrl(rawUrl, xHarnessUrl);
  let webhookUrl: string | null = null;
  if (rawUrl) {
    if (isGate) {
      webhookUrl = rawUrl;
    } else {
      try {
        webhookUrl = new URL(rawUrl).origin;
      } catch {
        webhookUrl = null;
      }
    }
  }
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    fields: JSON.parse(row.fields || '[]') as unknown[],
    isActive: Boolean(row.is_active),
    ogTitle: row.og_title,
    ogDescription: row.og_description,
    ogImageUrl: row.og_image_url,
    onSubmitMessageContent: row.on_submit_message_content,
    onSubmitWebhookUrl: webhookUrl,
    onSubmitWebhookFailMessage: row.on_submit_webhook_fail_message,
    ...(isGate && row.on_submit_webhook_headers
      ? { onSubmitWebhookHeaders: row.on_submit_webhook_headers }
      : {}),
    // 締切 (受付停止) をクライアントが入力前に知るための値。46 項目を
    // 埋めきってから送信時 403 で初めて締切を知る、を避ける
    ...(jukuSettings ? { isOpen: Boolean(jukuSettings.is_open) } : {}),
  };
}

function serializeSubmission(row: DbFormSubmission & { friend_name?: string | null }) {
  return {
    id: row.id,
    formId: row.form_id,
    friendId: row.friend_id,
    friendName: row.friend_name || null,
    data: JSON.parse(row.data || '{}') as Record<string, unknown>,
    createdAt: row.created_at,
  };
}

// GET /api/forms — list all forms (with submission stats + delivering accounts)
forms.get('/api/forms', async (c) => {
  try {
    const items = await getFormsWithStats(c.env.DB);
    return c.json({
      success: true,
      data: items.map((row) =>
        serializeForm(row, {
          lastSubmittedAt: row.last_submitted_at,
          usedByAccounts: row.used_by_accounts,
        }),
      ),
    });
  } catch (err) {
    console.error('GET /api/forms error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/forms/:id — get form
forms.get('/api/forms/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const form = await getFormById(c.env.DB, id);
    if (!form) {
      return c.json({ success: false, error: 'Form not found' }, 404);
    }
    // authMiddleware はこのパスの GET をスキップするため、資格情報があれば
    // ここで任意検証する。認証済み (SDK / MCP / 管理画面) は全フィールド、
    // 無認証 (LIFF 公開取得) は絞った形を返す
    const { staff } = await resolveStaffAuth(c);
    if (staff) {
      return c.json({ success: true, data: serializeForm(form) });
    }
    const jukuSettings = await getJukuFormSettings(c.env.DB, id);
    return c.json({
      success: true,
      data: serializePublicForm(form, c.env.X_HARNESS_URL, jukuSettings),
    });
  } catch (err) {
    console.error('GET /api/forms/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/forms — create form
forms.post('/api/forms', requireRole('owner', 'admin'), async (c) => {
  try {
    const body = await c.req.json<{
      name: string;
      description?: string | null;
      fields?: unknown[];
      onSubmitTagId?: string | null;
      onSubmitScenarioId?: string | null;
      onSubmitMessageType?: 'text' | 'flex' | null;
      onSubmitMessageContent?: string | null;
      onSubmitWebhookUrl?: string | null;
      onSubmitWebhookHeaders?: string | null;
      onSubmitWebhookFailMessage?: string | null;
      saveToMetadata?: boolean;
      ogTitle?: string | null;
      ogDescription?: string | null;
      ogImageUrl?: string | null;
      disableRewardResolution?: boolean;
    }>();

    if (!body.name?.trim()) {
      return c.json({ success: false, error: 'name is required' }, 400);
    }

    const form = await createForm(c.env.DB, {
      name: body.name.trim(),
      description: body.description ?? null,
      fields: JSON.stringify(body.fields ?? []),
      onSubmitTagId: body.onSubmitTagId ?? null,
      onSubmitScenarioId: body.onSubmitScenarioId ?? null,
      onSubmitMessageType: body.onSubmitMessageType ?? null,
      onSubmitMessageContent: body.onSubmitMessageContent ?? null,
      onSubmitWebhookUrl: body.onSubmitWebhookUrl ?? null,
      onSubmitWebhookHeaders: body.onSubmitWebhookHeaders ?? null,
      onSubmitWebhookFailMessage: body.onSubmitWebhookFailMessage ?? null,
      saveToMetadata: body.saveToMetadata,
      ogTitle: body.ogTitle ?? null,
      ogDescription: body.ogDescription ?? null,
      ogImageUrl: body.ogImageUrl ?? null,
      disableRewardResolution: body.disableRewardResolution,
    });

    return c.json({ success: true, data: serializeForm(form) }, 201);
  } catch (err) {
    console.error('POST /api/forms error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// PUT /api/forms/:id — update form
forms.put('/api/forms/:id', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    const body = await c.req.json<{
      name?: string;
      description?: string | null;
      fields?: unknown[];
      onSubmitTagId?: string | null;
      onSubmitScenarioId?: string | null;
      onSubmitMessageType?: 'text' | 'flex' | null;
      onSubmitMessageContent?: string | null;
      onSubmitWebhookUrl?: string | null;
      onSubmitWebhookHeaders?: string | null;
      onSubmitWebhookFailMessage?: string | null;
      saveToMetadata?: boolean;
      isActive?: boolean;
      ogTitle?: string | null;
      ogDescription?: string | null;
      ogImageUrl?: string | null;
      disableRewardResolution?: boolean;
    }>();

    // POST と同じ必須制約を更新にも課す (空名はタブタイトル等の表示が壊れる)
    if (body.name !== undefined && !body.name.trim()) {
      return c.json({ success: false, error: 'name must not be empty' }, 400);
    }

    // Only include fields that were explicitly sent (avoid undefined → null conversion)
    const updates: Record<string, unknown> = {};
    if (body.name !== undefined) updates.name = body.name.trim();
    if (body.description !== undefined) updates.description = body.description;
    if (body.fields !== undefined) updates.fields = JSON.stringify(body.fields);
    if (body.onSubmitTagId !== undefined) updates.onSubmitTagId = body.onSubmitTagId;
    if (body.onSubmitScenarioId !== undefined) updates.onSubmitScenarioId = body.onSubmitScenarioId;
    if (body.onSubmitMessageType !== undefined) updates.onSubmitMessageType = body.onSubmitMessageType;
    if (body.onSubmitMessageContent !== undefined) updates.onSubmitMessageContent = body.onSubmitMessageContent;
    if (body.onSubmitWebhookUrl !== undefined) updates.onSubmitWebhookUrl = body.onSubmitWebhookUrl;
    if (body.onSubmitWebhookHeaders !== undefined) updates.onSubmitWebhookHeaders = body.onSubmitWebhookHeaders;
    if (body.onSubmitWebhookFailMessage !== undefined) updates.onSubmitWebhookFailMessage = body.onSubmitWebhookFailMessage;
    if (body.saveToMetadata !== undefined) updates.saveToMetadata = body.saveToMetadata;
    if (body.isActive !== undefined) updates.isActive = body.isActive;
    if (body.ogTitle !== undefined) updates.ogTitle = body.ogTitle;
    if (body.ogDescription !== undefined) updates.ogDescription = body.ogDescription;
    if (body.ogImageUrl !== undefined) updates.ogImageUrl = body.ogImageUrl;
    if (body.disableRewardResolution !== undefined)
      updates.disableRewardResolution = body.disableRewardResolution;

    const updated = await updateForm(c.env.DB, id, updates as any);

    if (!updated) {
      return c.json({ success: false, error: 'Form not found' }, 404);
    }

    return c.json({ success: true, data: serializeForm(updated) });
  } catch (err) {
    console.error('PUT /api/forms/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// DELETE /api/forms/:id
forms.delete('/api/forms/:id', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    const form = await getFormById(c.env.DB, id);
    if (!form) {
      return c.json({ success: false, error: 'Form not found' }, 404);
    }
    await deleteForm(c.env.DB, id);
    return c.json({ success: true, data: null });
  } catch (err) {
    console.error('DELETE /api/forms/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/forms/:id/submissions — list submissions
forms.get('/api/forms/:id/submissions', async (c) => {
  try {
    const id = c.req.param('id');
    const form = await getFormById(c.env.DB, id);
    if (!form) {
      return c.json({ success: false, error: 'Form not found' }, 404);
    }
    const submissions = await getFormSubmissions(c.env.DB, id);
    return c.json({ success: true, data: submissions.map(serializeSubmission) });
  } catch (err) {
    console.error('GET /api/forms/:id/submissions error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/forms/:id/opened — record form open event (public, used by LIFF)
forms.post('/api/forms/:id/opened', async (c) => {
  try {
    const formId = c.req.param('id');
    const body = await c.req.json<{ lineUserId?: string; friendId?: string }>();
    const lineUserId = body.lineUserId;
    const friendId = body.friendId;

    // juku フォームは ID トークンで確定した userId から friend を解決する。
    // 既存フォームは users.id を friendId として送ってくるため form_opens.friend_id
    // が欠落するが、その挙動は温存する (juku 経路でだけ不整合を解消する)
    const jukuSettings = await getJukuFormSettings(c.env.DB, formId);
    if (jukuSettings) {
      const verifiedUserId = await verifyLineUserIdSafely(c);
      const jukuFriend = verifiedUserId
        ? await getJukuFriendByLineUserId(c.env.DB, verifiedUserId, jukuSettings.line_account_id)
        : null;
      await c.env.DB.prepare(
        'INSERT INTO form_opens (id, form_id, friend_id, friend_name, opened_at) VALUES (?, ?, ?, ?, ?)',
      ).bind(
        crypto.randomUUID(),
        formId,
        jukuFriend?.id ?? null,
        jukuFriend?.display_name ?? null,
        jstNow(),
      ).run();
      return c.json({ success: true });
    }

    // Resolve friend
    let friend = friendId
      ? await getFriendById(c.env.DB, friendId)
      : lineUserId
        ? await getFriendByLineUserId(c.env.DB, lineUserId)
        : null;

    const now = jstNow();
    await c.env.DB.prepare(
      'INSERT INTO form_opens (id, form_id, friend_id, friend_name, opened_at) VALUES (?, ?, ?, ?, ?)',
    ).bind(
      crypto.randomUUID(),
      formId,
      friend?.id ?? null,
      friend?.display_name ?? null,
      now,
    ).run();

    return c.json({ success: true });
  } catch (err) {
    console.error('POST /api/forms/:id/opened error:', err);
    return c.json({ success: true }); // non-blocking, always succeed
  }
});

// POST /api/forms/:id/partial — save survey answers without x_username (public, used by LIFF page 1)
forms.post('/api/forms/:id/partial', async (c) => {
  try {
    const formId = c.req.param('id');
    const body = await c.req.json<{ lineUserId?: string; friendId?: string; data?: Record<string, unknown> }>();

    // Resolve friend
    let friend = body.friendId
      ? await getFriendById(c.env.DB, body.friendId)
      : body.lineUserId
        ? await getFriendByLineUserId(c.env.DB, body.lineUserId)
        : null;

    if (!friend) {
      return c.json({ success: false, error: 'Friend not found' }, 404);
    }

    // Save survey data to friend metadata (merge with existing)
    const existingMeta = friend.metadata ? JSON.parse(friend.metadata) : {};
    const merged = { ...existingMeta, ...body.data };
    await c.env.DB.prepare(
      'UPDATE friends SET metadata = ?, updated_at = ? WHERE id = ?',
    ).bind(JSON.stringify(merged), jstNow(), friend.id).run();

    return c.json({ success: true });
  } catch (err) {
    console.error('POST /api/forms/:id/partial error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/forms/:id/draft — juku フォームのドラフト取得 (ID トークン必須)。
// 既存フォームの POST /partial は挙動温存のためそのまま残す
forms.get('/api/forms/:id/draft', async (c) => {
  try {
    const formId = c.req.param('id');
    const settings = await getJukuFormSettings(c.env.DB, formId);
    if (!settings) {
      return c.json({ success: false, error: 'Draft is not available for this form' }, 404);
    }
    const lineUserId = await verifyLineUserIdSafely(c);
    if (!lineUserId) {
      return c.json({ success: false, error: 'Unauthorized' }, 401);
    }
    const draft = await getJukuFormDraft(c.env.DB, formId, lineUserId);
    if (!draft) {
      return c.json({ success: true, data: null });
    }
    return c.json({
      success: true,
      data: {
        data: JSON.parse(draft.data || '{}') as Record<string, unknown>,
        sectionIndex: draft.section_index,
        updatedAt: draft.updated_at,
      },
    });
  } catch (err) {
    console.error('GET /api/forms/:id/draft error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// PUT /api/forms/:id/draft — セクション通過時の一時保存 (ID トークン必須)
forms.put('/api/forms/:id/draft', async (c) => {
  try {
    const formId = c.req.param('id');
    const settings = await getJukuFormSettings(c.env.DB, formId);
    if (!settings) {
      return c.json({ success: false, error: 'Draft is not available for this form' }, 404);
    }
    const lineUserId = await verifyLineUserIdSafely(c);
    if (!lineUserId) {
      return c.json({ success: false, error: 'Unauthorized' }, 401);
    }
    const body = await c.req.json<{ data?: Record<string, unknown>; sectionIndex?: number }>();
    await upsertJukuFormDraft(c.env.DB, {
      formId,
      lineUserId,
      data: JSON.stringify(body.data ?? {}),
      sectionIndex: typeof body.sectionIndex === 'number' ? body.sectionIndex : null,
    });
    return c.json({ success: true });
  } catch (err) {
    console.error('PUT /api/forms/:id/draft error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/forms/:id/submit — submit form (public, used by LIFF)
forms.post('/api/forms/:id/submit', async (c) => {
  try {
    const formId = c.req.param('id');
    const form = await getFormById(c.env.DB, formId);
    if (!form) {
      return c.json({ success: false, error: 'Form not found' }, 404);
    }
    // juku_form_settings に登録があるフォームだけ juku 経路。未登録フォームは
    // 検証・partial・副作用とも完全に従来経路 (1 行も挙動を変えない)。
    // is_active の評価より先に分岐するのは、受付済み送信の再送 (冪等キーによる
    // 復元) をフォーム無効化で塞がないため — juku 経路では新規受付のときだけ
    // is_active を見る (handleJukuSubmit の ③)
    const jukuSettings = await getJukuFormSettings(c.env.DB, formId);
    if (jukuSettings) {
      // await しないと reject がこの try/catch をすり抜け、未処理の rejection に
      // なる (レスポンスが返らない)
      return await handleJukuSubmit(c, form, jukuSettings);
    }

    if (!form.is_active) {
      return c.json({ success: false, error: 'This form is no longer accepting responses' }, 400);
    }

    const body = await c.req.json<{
      lineUserId?: string;
      friendId?: string;
      data?: Record<string, unknown>;
      _skipWebhook?: boolean;
      trackedLinkId?: string;
    }>();

    const submissionData = body.data ?? {};

    // Validate required fields
    const fields = JSON.parse(form.fields || '[]') as Array<{
      name: string;
      label: string;
      type: string;
      required?: boolean;
    }>;

    for (const field of fields) {
      if (field.required) {
        const val = submissionData[field.name];
        if (val === undefined || val === null || val === '') {
          return c.json(
            { success: false, error: `${field.label} は必須項目です` },
            400,
          );
        }
      }
    }

    // Resolve friend by lineUserId or friendId
    let friendId: string | null = body.friendId ?? null;
    if (!friendId && body.lineUserId) {
      const friend = await getFriendByLineUserId(c.env.DB, body.lineUserId);
      if (friend) {
        friendId = friend.id;
      }
    }

    // Webhook gate — skip if client pre-verified via repliers endpoint
    delete submissionData._webhookVerified;
    const skipWebhook = Boolean(body._skipWebhook);
    delete submissionData._skipWebhook;
    let webhookData: Record<string, unknown> | null = null;
    if (form.on_submit_webhook_url && !skipWebhook) {
      const webhookResult = await callFormWebhook(form, submissionData);
      webhookData = webhookResult.data as Record<string, unknown> | null;
      if (!webhookResult.passed) {
        // Webhook rejected — send fail message and stop
        if (form.on_submit_webhook_fail_message && friendId) {
          const friend = await getFriendById(c.env.DB, friendId);
          if (friend?.line_user_id) {
            try {
              const { LineClient } = await import('@line-crm/line-sdk');
              let accessToken = c.env.LINE_CHANNEL_ACCESS_TOKEN;
              if ((friend as unknown as Record<string, unknown>).line_account_id) {
                const { getLineAccountById } = await import('@line-crm/db');
                const account = await getLineAccountById(c.env.DB, (friend as unknown as Record<string, unknown>).line_account_id as string);
                if (account) accessToken = account.channel_access_token;
              }
              const lineClient = new LineClient(accessToken);
              await lineClient.pushMessage(friend.line_user_id, [{ type: 'text', text: form.on_submit_webhook_fail_message }]);
              await c.env.DB
                .prepare(
                  `INSERT INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id, source, created_at)
                   VALUES (?, ?, 'outgoing', 'text', ?, NULL, NULL, 'auto_reply', ?)`,
                )
                .bind(crypto.randomUUID(), friend.id, form.on_submit_webhook_fail_message, jstNow())
                .run();
            } catch (e) {
              console.error('Failed to send webhook fail message:', e);
            }
          }
        }
        // Still save the submission for records
        const submission = await createFormSubmission(c.env.DB, {
          formId,
          friendId: friendId || null,
          data: JSON.stringify({ ...submissionData, _webhookResult: webhookResult.data }),
        });
        return c.json({ success: true, data: { ...serializeSubmission(submission), webhookPassed: false, webhookData: webhookResult.data } }, 201);
      }
    }

    // Save submission (friendId null if not resolved — avoids FK constraint)
    const submission = await createFormSubmission(c.env.DB, {
      formId,
      friendId: friendId || null,
      data: JSON.stringify(submissionData),
    });

    // Side effects (best-effort, don't fail the request)
    if (friendId) {
      const db = c.env.DB;
      const now = jstNow();

      // Resolve reward template per-campaign.
      //
      // Priority:
      //   1. body.trackedLinkId (= ?ref= from /r/:ref → LIFF → form). This lets
      //      X Harness campaign settings drive the reward, even for friends who
      //      were originally added via a different campaign.
      //   2. Fallback to friends.first_tracked_link_id (first-touch attribution)
      //      so existing tracked links without ref pass-through still work.
      //
      // This OVERRIDES form.on_submit_message_*.
      //
      // Note: anti-replay (preventing the same friend from claiming the same
      // reward twice via URL tampering) is intentionally NOT enforced. The
      // product is opt-in oriented and the engagement gate handles real
      // anti-fraud upstream.
      //
      // disable_reward_resolution=1 のフォームは reward 経路を持たない (migration
      // 053)。既定 0 なので既存フォームの挙動は変わらない。
      let rewardTemplate: import('@line-crm/db').MessageTemplate | null = null;
      if (!form.disable_reward_resolution) {
        const { getFriendById, getTrackedLinkById, getMessageTemplateById } = await import('@line-crm/db');
        const { resolveRewardTemplate } = await import('../services/reward-resolver.js');
        rewardTemplate = await resolveRewardTemplate(
          db,
          {
            friendId,
            requestedTrackedLinkId: body.trackedLinkId ?? null,
          },
          { getFriendById, getTrackedLinkById, getMessageTemplateById },
        );
      }

      const sideEffects: Promise<unknown>[] = [];

      // Save response data to friend's metadata
      if (form.save_to_metadata) {
        sideEffects.push(
          (async () => {
            const friend = await getFriendById(db, friendId!);
            if (!friend) return;
            const existing = JSON.parse(friend.metadata || '{}') as Record<string, unknown>;
            const merged = { ...existing, ...submissionData };
            await db
              .prepare(`UPDATE friends SET metadata = ?, updated_at = ? WHERE id = ?`)
              .bind(JSON.stringify(merged), now, friendId)
              .run();
          })(),
        );
      }

      // Add tag — guarded attach so a tag_added-triggered scenario fires on
      // first-time submit (and never re-fires on duplicate submits).
      if (form.on_submit_tag_id) {
        sideEffects.push(attachTagAndFireSideEffects(db, friendId, form.on_submit_tag_id, {
          defaultAccessToken: c.env.LINE_CHANNEL_ACCESS_TOKEN,
          workerUrl: c.env.WORKER_URL,
        }));
      }

      // Enroll in scenario
      if (form.on_submit_scenario_id) {
        sideEffects.push(enrollFriendInScenario(db, friendId, form.on_submit_scenario_id));
      }

      // If webhook returned a join_url (e.g. Meet Harness), send a Flex button to the user
      if (webhookData?.join_url) {
        sideEffects.push(
          (async () => {
            const friend = await getFriendById(db, friendId!);
            if (!friend?.line_user_id) return;
            const { LineClient } = await import('@line-crm/line-sdk');
            let accessToken = c.env.LINE_CHANNEL_ACCESS_TOKEN;
            if ((friend as unknown as Record<string, unknown>).line_account_id) {
              const { getLineAccountById } = await import('@line-crm/db');
              const account = await getLineAccountById(db, (friend as unknown as Record<string, unknown>).line_account_id as string);
              if (account) accessToken = account.channel_access_token;
            }
            const lineClient = new LineClient(accessToken);
            const joinUrl = String(webhookData!.join_url);
            const meetFlex = {
              type: 'bubble',
              header: {
                type: 'box', layout: 'vertical',
                contents: [
                  { type: 'text', text: 'ヒアリングの準備ができました', size: 'md', weight: 'bold', color: '#1e293b' },
                ],
                paddingAll: '20px', backgroundColor: '#f0f9ff',
              },
              body: {
                type: 'box', layout: 'vertical',
                contents: [
                  { type: 'text', text: 'アンケートありがとうございます。続けて短いヒアリングにご協力ください。', size: 'sm', color: '#475569', wrap: true },
                ],
                paddingAll: '20px',
              },
              footer: {
                type: 'box', layout: 'vertical',
                contents: [
                  {
                    type: 'button', style: 'primary', color: '#4CAF50',
                    action: { type: 'uri', label: 'ヒアリングを始める', uri: joinUrl },
                  },
                ],
                paddingAll: '16px',
              },
            };
            await lineClient.pushMessage(friend.line_user_id, [
              { type: 'flex', altText: 'ヒアリングの準備ができました', contents: meetFlex },
            ]);
            await db
              .prepare(
                `INSERT INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id, source, created_at)
                 VALUES (?, ?, 'outgoing', 'flex', ?, NULL, NULL, 'auto_reply', ?)`,
              )
              .bind(crypto.randomUUID(), friend.id, JSON.stringify(meetFlex), jstNow())
              .run();
          })(),
        );
      }

      // Send confirmation message with submitted data back to user
      sideEffects.push(
        (async () => {
          console.log('Form reply: starting for friendId', friendId);
          const friend = await getFriendById(db, friendId!);
          if (!friend?.line_user_id) { console.log('Form reply: no line_user_id'); return; }
          console.log('Form reply: sending to', friend.line_user_id);
          const { LineClient } = await import('@line-crm/line-sdk');
          // Resolve access token from friend's account (multi-account support)
          let accessToken = c.env.LINE_CHANNEL_ACCESS_TOKEN;
          if ((friend as unknown as Record<string, unknown>).line_account_id) {
            const { getLineAccountById } = await import('@line-crm/db');
            const account = await getLineAccountById(db, (friend as unknown as Record<string, unknown>).line_account_id as string);
            if (account) accessToken = account.channel_access_token;
          }
          const lineClient = new LineClient(accessToken);
          const { buildMessage, expandVariables } = await import('../services/step-delivery.js');
          const apiOrigin = new URL(c.req.url).origin;
          const { resolveMetadata } = await import('../services/step-delivery.js');
          const resolvedMeta = await resolveMetadata(c.env.DB, { user_id: (friend as unknown as Record<string, string | null>).user_id, metadata: (friend as unknown as Record<string, string | null>).metadata });
          const friendData = {
            id: friend.id,
            display_name: friend.display_name,
            user_id: (friend as unknown as Record<string, string | null>).user_id,
            ref_code: (friend as unknown as Record<string, string | null>).ref_code,
            metadata: resolvedMeta,
          };

          // Build diagnostic result Flex card showing their answers
          const entries = Object.entries(submissionData as Record<string, unknown>);
          const answerRows = entries.map(([key, value]) => {
            const field = form.fields ? (JSON.parse(form.fields) as Array<{ name: string; label: string }>).find((f: { name: string }) => f.name === key) : null;
            const label = field?.label || key;
            const val = Array.isArray(value) ? value.join(', ') : (value !== null && value !== undefined && value !== '') ? String(value) : '-';
            return {
              type: 'box' as const, layout: 'vertical' as const, margin: 'md' as const,
              contents: [
                { type: 'text' as const, text: label, size: 'xxs' as const, color: '#64748b' },
                { type: 'text' as const, text: val, size: 'sm' as const, color: '#1e293b', weight: 'bold' as const, wrap: true },
              ],
            };
          });

          const resultFlex = {
            type: 'bubble', size: 'giga',
            header: {
              type: 'box', layout: 'vertical',
              contents: [
                { type: 'text', text: '診断結果', size: 'lg', weight: 'bold', color: '#1e293b' },
                { type: 'text', text: `${friend.display_name || ''}さんの回答`, size: 'xs', color: '#64748b', margin: 'sm' },
              ],
              paddingAll: '20px', backgroundColor: '#f0fdf4',
            },
            body: {
              type: 'box', layout: 'vertical',
              contents: [
                ...answerRows,
                { type: 'separator', margin: 'lg' },
                { type: 'text', text: '他社サービスでは、フォームの回答内容に合わせたリアルタイム返信はできません。LINE Harnessだからこそ可能な体験です。', size: 'xs', color: '#06C755', weight: 'bold', wrap: true, margin: 'lg' },
              ],
              paddingAll: '20px',
            },
          };

          const messages: ReturnType<typeof buildMessage>[] = [];

          const { buildRewardMessage } = await import('../services/reward-message.js');
          const rewardFromTrackedLink = buildRewardMessage(rewardTemplate, friend.display_name);

          if (rewardFromTrackedLink) {
            // Tracked-link reward template overrides everything (per-campaign reward)
            messages.push(rewardFromTrackedLink as ReturnType<typeof buildMessage>);
          } else if (form.on_submit_message_type && form.on_submit_message_content) {
            // Custom form message replaces default diagnostic result
            const expanded = expandVariables(form.on_submit_message_content, friendData, apiOrigin, form.on_submit_message_type);
            // 1:1 push → /t リンクに f=<friendId> を焼き込み (LIFF 識別ホップ回避)
            const { appendFriendToTrackedLinks } = await import('../services/auto-track.js');
            const decorated = await appendFriendToTrackedLinks(db, expanded, apiOrigin, friend.id);
            messages.push(buildMessage(form.on_submit_message_type, decorated));
          } else {
            // Default: send diagnostic result Flex
            messages.push(buildMessage('flex', JSON.stringify(resultFlex)));
          }

          await lineClient.pushMessage(friend.line_user_id, messages);

          // Mirror every pushed message into messages_log so the dashboard chat
          // view stays consistent with what the user actually receives in LINE.
          // Without this the form's auto-reply is invisible to operators.
          const { messageToLogPayload } = await import('../services/step-delivery.js');
          const sentAt = jstNow();
          for (const m of messages) {
            const payload = messageToLogPayload(m);
            await db
              .prepare(
                `INSERT INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id, source, created_at)
                 VALUES (?, ?, 'outgoing', ?, ?, NULL, NULL, 'auto_reply', ?)`,
              )
              .bind(crypto.randomUUID(), friend.id, payload.messageType, payload.content, sentAt)
              .run();
          }
        })(),
      );

      if (sideEffects.length > 0) {
        const results = await Promise.allSettled(sideEffects);
        for (const r of results) {
          if (r.status === 'rejected') console.error('Form side-effect failed:', r.reason);
        }
      }
    }

    return c.json({ success: true, data: serializeSubmission(submission) }, 201);
  } catch (err) {
    console.error('POST /api/forms/:id/submit error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── juku (志望校選び塾) 応募フォーム ──────────────────────────────────────────

/**
 * ID トークンの検証。戻り値 null に加えて例外 (LINE verify API 障害・
 * getLineAccounts 失敗) も「検証不能」として扱う。素で呼ぶと 500 になり、
 * 本来は未紐づけ応募として受け付けるべき送信を拒否してしまう。
 */
async function verifyLineUserIdSafely(c: Context<Env>): Promise<string | null> {
  try {
    return await verifyCallerLineUserId(c.req.header('Authorization'), c.env);
  } catch (err) {
    console.error('juku: id token verification failed:', err);
    return null;
  }
}

function serializeJukuResult(submission: DbFormSubmission, applicationId: string) {
  return {
    success: true,
    data: { ...serializeSubmission(submission), applicationId },
  };
}

/**
 * 応募の送信 (実装要件定義書 §3 の順序):
 *   ①ID トークン検証 → ②冪等キーの照合 → ③is_open → ④検証 → ⑤claim →
 *   ⑥submission 作成 (key を刻む) → ⑦intake → ⑧応答を claim 行に保存
 */
async function handleJukuSubmit(
  c: Context<Env>,
  form: DbForm,
  settings: JukuFormSettingsRow,
): Promise<Response> {
  const db = c.env.DB;
  const formId = form.id;

  // ① 本人性検証 (検証不能なら未紐づけ応募として受け付ける)
  const verifiedUserId = await verifyLineUserIdSafely(c);

  const body = await c.req.json<{ data?: Record<string, unknown> }>();
  const submissionData = body.data ?? {};

  // クライアントがキーを付けられなかった場合はサーバーで採番する。受付を
  // 拒否するより、重複応募を §7.2.2 の重複判定で検知させるほうが実害が小さい
  const headerKey = c.req.header('Idempotency-Key')?.trim();
  const idempotencyKey = headerKey || crypto.randomUUID();

  const fields = JSON.parse(form.fields || '[]') as JukuFormField[];
  const validationError = validateJukuSubmission(fields, submissionData);

  // ② 既存 claim の照合 (受付済み送信の再送は is_active・is_open・validation を
  // 再評価しない)
  let claim = await getJukuIdempotencyKey(db, idempotencyKey);

  if (!claim) {
    // ③ フォーム無効化・締切
    if (!form.is_active) {
      return c.json({ success: false, error: 'This form is no longer accepting responses' }, 400);
    }
    if (!settings.is_open) {
      return c.json({ success: false, error: CLOSED_FORM_MESSAGE }, 403);
    }
    // ④ サーバー側検証
    if (validationError) {
      return c.json({ success: false, error: validationError.message }, 400);
    }
    // ⑤ claim (INSERT が通った側だけが本処理に進む)
    const claimed = await claimJukuIdempotencyKey(db, {
      key: idempotencyKey,
      formId,
      lineUserId: verifiedUserId,
    });
    if (!claimed) claim = await getJukuIdempotencyKey(db, idempotencyKey);
  }

  // 本人性の照合規則は claim 行の規則そのものなので db 側の述語を使う
  if (claim && !isJukuIdempotencyClaimCompatible(claim, { formId, lineUserId: verifiedUserId })) {
    return c.json({ success: false, error: 'Idempotency-Key conflict' }, 409);
  }

  // 新規保存する経路の友だち解決は、今回のリクエストで検証できた userId だけを
  // 使う (claim にある userId を新しい回答の帰属に流用しない)
  const verifiedFriend = verifiedUserId
    ? await getJukuFriendByLineUserId(db, verifiedUserId, settings.line_account_id)
    : null;

  const intakeInput = {
    form,
    settings,
    friendId: verifiedFriend?.id ?? null,
    lineUserId: verifiedUserId,
    apiOrigin: new URL(c.req.url).origin,
  };

  if (claim) {
    if (verifiedUserId && !claim.line_user_id) {
      await fillJukuIdempotencyLineUserId(db, idempotencyKey, verifiedUserId);
    }

    if (claim.response) {
      return c.json(JSON.parse(claim.response) as Record<string, unknown>, 201);
    }

    // 応答喪失後の復元。本人性は claim 行で判定済みなので key + form_id で引く
    const saved = await getFormSubmissionByIdempotencyKey(db, formId, idempotencyKey);
    if (saved) {
      // 保存済み応募の再開に限り、claim 行に記録済みの line_user_id を本人性の
      // 正とする。初回に検証できた本人性を、再送時の verify API 障害で失って
      // 未紐づけ応募に降格させないため (新規保存の経路には適用しない)
      const recoveredUserId = verifiedUserId ?? claim.line_user_id;
      const recoveredFriend =
        recoveredUserId === verifiedUserId
          ? verifiedFriend
          : recoveredUserId
            ? await getJukuFriendByLineUserId(db, recoveredUserId, settings.line_account_id)
            : null;

      const { application } = await runJukuIntake(c.env, {
        ...intakeInput,
        friendId: recoveredFriend?.id ?? null,
        lineUserId: recoveredUserId,
        formSubmissionId: saved.id,
      });
      const payload = serializeJukuResult(saved, application.id);
      await saveJukuIdempotencyResponse(db, idempotencyKey, JSON.stringify(payload));
      return c.json(payload, 201);
    }

    const claimAge = Date.now() - new Date(claim.created_at).getTime();
    if (!(claimAge > STALE_CLAIM_MS)) {
      // 先行リクエストが実行中。即時に引き継ぐと二重 submission になる
      return c.json(
        { success: false, error: '送信処理中です。しばらくしてからお試しください。' },
        409,
        { 'Retry-After': '3' },
      );
    }
    // 先行は死んだとみなして引き継ぐ。ここで保存するのは今回のリクエストの
    // 回答なので、先行が通した検証には依拠せず改めて検証する
    if (validationError) {
      return c.json({ success: false, error: validationError.message }, 400);
    }
  }

  // ⑥ submission の作成 INSERT 自体に冪等キーを刻む
  const submission = await createFormSubmission(db, {
    formId,
    friendId: verifiedFriend?.id ?? null,
    data: JSON.stringify(submissionData),
    idempotencyKey,
  });
  await attachSubmissionToJukuIdempotencyKey(db, idempotencyKey, submission.id);

  // ⑦ 応募受付 (副作用の失敗は integrity_error に記録され、応答は 201 のまま)
  const { application } = await runJukuIntake(c.env, {
    ...intakeInput,
    formSubmissionId: submission.id,
  });

  // ⑧ 応答を claim 行に保存 (以降の再送はここから即返却される)
  const payload = serializeJukuResult(submission, application.id);
  await saveJukuIdempotencyResponse(db, idempotencyKey, JSON.stringify(payload));
  return c.json(payload, 201);
}

async function callFormWebhook(
  form: DbForm,
  submissionData: Record<string, unknown>,
): Promise<{ passed: boolean; data: unknown }> {
  if (!form.on_submit_webhook_url) return { passed: true, data: null };

  try {
    // Replace {field_name} placeholders in URL with submitted values
    let url = form.on_submit_webhook_url;
    for (const [key, value] of Object.entries(submissionData)) {
      url = url.replace(`{${key}}`, encodeURIComponent(String(value ?? '')));
    }

    // Parse headers
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (form.on_submit_webhook_headers) {
      try {
        const parsed = JSON.parse(form.on_submit_webhook_headers) as Record<string, string>;
        Object.assign(headers, parsed);
      } catch { /* ignore invalid headers */ }
    }

    // Determine method: GET if URL has {placeholders} replaced, POST otherwise
    const isGet = form.on_submit_webhook_url.includes('{');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    const res = await fetch(url, {
      method: isGet ? 'GET' : 'POST',
      headers,
      signal: controller.signal,
      ...(isGet ? {} : { body: JSON.stringify(submissionData) }),
    });
    clearTimeout(timeout);

    if (!res.ok) {
      return { passed: false, data: { error: `HTTP ${res.status}` } };
    }

    const data = await res.json() as Record<string, unknown>;

    // Check for eligibility — support both { eligible: bool } and { success: bool, data: { eligible: bool } }
    const eligible = data.eligible ?? (data.data as Record<string, unknown> | undefined)?.eligible ?? data.success;
    return { passed: Boolean(eligible), data };
  } catch (err) {
    console.error('Form webhook error:', err);
    return { passed: false, data: { error: String(err) } };
  }
}

export { forms };
