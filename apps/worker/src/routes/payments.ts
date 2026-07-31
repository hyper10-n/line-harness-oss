import { Hono, type Context } from 'hono';
import {
  cancelPayment,
  claimPaymentLinkNotification,
  clearPaymentSession,
  expirePayment,
  extendPaymentDueAt,
  getFriendById,
  getJukuApplicationById,
  getLivePaymentByTarget,
  getPaymentLinkByTarget,
  getPaymentLinkByToken,
  isPaymentLinkSendable,
  isTimeBefore,
  jstNow,
  recordPaymentIntegrityError,
  reactivateExpiredPayment,
  recordPaymentLinkOpen,
  regeneratePaymentLinkToken,
  resolvePaymentNotification,
  setPaymentLinkRevoked,
  syncPromotionDeadlineOnSend,
  type PaymentRow,
} from '@line-crm/db';
import type { Payment } from '@line-crm/shared';
import { requireRole } from '../middleware/role-guard.js';
import { verifyCallerLineUserIdDetailed } from '../services/liff-auth.js';
import { resolveStripeClient } from '../services/stripe-client.js';
import { issuePaymentSession, type PaymentSessionMessageCode } from '../services/payment-session.js';
import {
  issueJukuTuitionPayment,
  normalizeDueAt,
  paymentLinkUrl,
  promotionProvisionalDueAt,
  JUKU_TUITION_PURPOSE,
  type PaymentIssueRejection,
} from '../services/payment-issue.js';
import type { Env } from '../index.js';

const payments = new Hono<Env>();

// ─── purpose ハンドラ登録 (§6-3-2「purpose 追加 = 契約 1 行 + handler 1 エントリ」) ──
//
// リダイレクタ / セッション発行の共通部から juku_applications へ直接参照しない
// ための薄い間接層。purpose を増やすときはここに 1 エントリ足すだけでよい。

interface PaymentPurposeIdentity {
  /** target_id の所有者の現在の line_user_id (NULL = 紐づけなし・応募不存在で照合不能) */
  resolveOwnerLineUserId(db: D1Database, targetId: string): Promise<string | null>;
  /** target_id の現在の friend_id (§6-3 手順 ⑤' の friend 整合検証用) */
  resolveCurrentFriendId(db: D1Database, targetId: string): Promise<string | null>;
}

const PAYMENT_PURPOSE_IDENTITY: Record<string, PaymentPurposeIdentity> = {
  [JUKU_TUITION_PURPOSE]: {
    async resolveOwnerLineUserId(db, targetId) {
      const application = await getJukuApplicationById(db, targetId);
      if (!application?.friend_id) return null;
      const friend = await getFriendById(db, application.friend_id);
      return friend?.line_user_id ?? null;
    },
    async resolveCurrentFriendId(db, targetId) {
      const application = await getJukuApplicationById(db, targetId);
      return application?.friend_id ?? null;
    },
  },
};

// ─── ユーザー向け案内文言 (判断 #6。Phase 1 §6-1 の文言をベースに実装時確定) ──────

const MESSAGES = {
  mismatch: 'このリンクはご本人専用です。LINEアプリからやり直してください。',
  expired: 'お支払いの期限が過ぎました。運営までお問い合わせください。',
  already_paid: 'すでにお支払いが完了しています。',
  revoked: 'このお支払いリンクは無効化されています。運営までお問い合わせください。',
  closed: 'このお支払いの受付は終了しました。',
  stripe_error: '決済サービスに接続できませんでした。時間をおいて再度お試しください。',
  // LINE API 障害・DB 失敗など「こちら側が確認できない」場合。再試行で直る
  verification_error: '確認中にエラーが発生しました。時間をおいて再度お試しください。',
  // ID トークン自体が無効・失効。開き直せば LIFF が新しいトークンを発行するので、
  // 再試行ではなく「開き直し」へ誘導する (再試行を促すと同じトークンで再び失敗する)
  session_expired:
    'セッションの有効期限が切れました。お手数ですが、リンクをもう一度開いてください。',
  unavailable: 'このリンクは現在ご利用いただけません。お問い合わせください。',
  confirming: 'お支払いを確認中です。しばらくお待ちください。',
  busy: 'ただいま混み合っています。時間をおいて再度お試しください。',
  // Stripe の 30 分下限を割った新規発行不可も、ユーザーには期限切れと同じ案内でよい
  expiring_soon: 'お支払いの期限が過ぎました。運営までお問い合わせください。',
} as const satisfies Record<string, string> & Record<PaymentSessionMessageCode, string>;

function serializePayment(row: PaymentRow): Payment {
  return {
    id: row.id,
    purpose: row.purpose,
    targetId: row.target_id,
    lineAccountId: row.line_account_id,
    friendId: row.friend_id,
    amount: row.amount,
    currency: row.currency,
    status: row.status,
    dueAt: row.due_at,
    stripeSessionId: row.stripe_session_id,
    stripeSessionUrl: row.stripe_session_url,
    sessionExpiresAt: row.session_expires_at,
    sessionSeq: row.session_seq,
    sessionClaimedAt: row.session_claimed_at,
    stripePaymentIntent: row.stripe_payment_intent,
    stripeChargeId: row.stripe_charge_id,
    livemode: row.livemode,
    paidAt: row.paid_at,
    refundedAt: row.refunded_at,
    refundedAmount: row.refunded_amount,
    sessionCheckedAt: row.session_checked_at,
    expiredAt: row.expired_at,
    canceledAt: row.canceled_at,
    effectsStatus: row.effects_status,
    effectsClaimedAt: row.effects_claimed_at,
    effectsAttempts: row.effects_attempts,
    effectsError: row.effects_error,
    integrityError: row.integrity_error,
    rev: row.rev,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 発行拒否の HTTP 写像。ガードそのものは services/payment-issue.ts が持つ —
 * 通知フロー (§7 の 5 手①) と同じ関数を通すため、条件をここに複製しない。
 */
const ISSUE_REJECTION: Record<PaymentIssueRejection, { status: 400 | 404 | 409; error: string; code: string }> = {
  application_not_found: { status: 404, error: 'Application not found', code: 'not_found' },
  status_not_payable: {
    status: 409,
    error: '支払対象外の応募です (accepted / promoted / confirmed のみ発行できます)',
    code: 'not_payable',
  },
  duplicate_application: {
    status: 409,
    error: '重複マークされた応募には発行できません',
    code: 'duplicate',
  },
  friend_not_linked: {
    status: 409,
    error: '友だち未紐づけの応募には発行できません',
    code: 'unlinked',
  },
  purpose_unavailable: { status: 409, error: 'payment purpose is not configured', code: 'purpose' },
  due_at_required: {
    status: 400,
    error: 'dueAt は必須です (繰り上げのみ発行時刻 + 48h の暫定値を自動設定します)',
    code: 'due_at_required',
  },
  due_at_invalid: { status: 400, error: 'dueAt is invalid', code: 'due_at_invalid' },
  due_at_past: {
    status: 400,
    error: '支払期限が過去の日時です。発行した瞬間に失効するので発行できません',
    code: 'due_at_past',
  },
  due_at_conflict: {
    status: 409,
    error:
      'この応募には既に別の期限で有効な決済があります。期限を変えるときは延長操作を使ってください',
    code: 'due_at_conflict',
  },
};

// ========== 発行 (管理側・§6-1) ==========
//
// `dueAt` は繰り上げ (promoted) だけ省略でき、その場合は発行時刻 + 48h の暫定値が
// 入る (§7 の 5 手①が要求する仕様値)。当選・手動 confirm への後追い請求は暦日の
// 締切が業務入力で、自動計算の根拠がデータモデルのどこにも無いため必須のまま。
payments.post('/api/juku/payments', requireRole('owner', 'admin'), async (c) => {
  try {
    const body = await c.req.json<{ applicationId?: string; dueAt?: string }>();
    if (!body.applicationId) {
      return c.json({ success: false, error: 'applicationId は必須です' }, 400);
    }

    const issued = await issueJukuTuitionPayment(c.env.DB, body.applicationId, {
      dueAt: body.dueAt ?? null,
    });
    if (!issued.ok) {
      const mapped = ISSUE_REJECTION[issued.reason];
      return c.json({ success: false, error: mapped.error, code: mapped.code }, mapped.status);
    }

    const base = c.env.WORKER_URL || new URL(c.req.url).origin;
    return c.json({
      success: true,
      data: {
        payment: serializePayment(issued.payment),
        created: issued.created,
        paymentUrl: paymentLinkUrl(base, issued.link.token),
      },
    });
  } catch (err) {
    console.error('POST /api/juku/payments error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ========== 決済リンクの個別送信 (§12-1) ==========
//
// 当落通知 (M3) の push が失敗確定した宛先への**再送経路**。一括通知基盤には
// 載せない (renderForTargets・3 hash ゲート・run claim は 1 件送信には過剰)。
//
// 手順は §12-1 の 5 段そのまま:
//   ①live 行の解決 (無ければ発行。revoked なら 409 — 無効化中の URL を送らない)
//   ②claim (live + 非 revoked を同一文の条件に畳んだ INSERT … SELECT)
//   ③push 直前の live + 非 revoked 再確認
//   ④push
//   ⑤resolve (+ 繰り上げの期限同期)
const LINK_MESSAGE = (url: string) =>
  `受講料のお支払い手続きのご案内です。\n以下のリンクからお手続きをお願いします。\n${url}`;

payments.post(
  '/api/juku/payments/:id/send-link',
  requireRole('owner', 'admin'),
  async (c) => {
    try {
      const applicationId = c.req.param('id')!;
      const application = await getJukuApplicationById(c.env.DB, applicationId);
      if (!application) {
        return c.json({ success: false, error: 'Application not found' }, 404);
      }

      // ① live 行の解決。無ければ発行までを担う (§6-1 をそのまま呼ぶ)
      let payment = await getLivePaymentByTarget(c.env.DB, JUKU_TUITION_PURPOSE, applicationId);
      if (!payment) {
        const issued = await issueJukuTuitionPayment(c.env.DB, applicationId);
        if (!issued.ok) {
          const mapped = ISSUE_REJECTION[issued.reason];
          return c.json({ success: false, error: mapped.error, code: mapped.code }, mapped.status);
        }
        payment = issued.payment;
      }

      const link = await getPaymentLinkByTarget(c.env.DB, JUKU_TUITION_PURPOSE, applicationId);
      if (!link) {
        return c.json({ success: false, error: '決済リンクが未発行です', code: 'no_link' }, 409);
      }
      if (link.revoked === 1) {
        // 無効化中の URL を送らない。再開は §12-3 の再有効化 / 再生成から
        return c.json(
          { success: false, error: 'この決済リンクは無効化されています', code: 'revoked' },
          409,
        );
      }
      if (!payment.friend_id) {
        return c.json(
          { success: false, error: 'この応募は友だちに紐づいていないため送信できません', code: 'friend_not_linked' },
          409,
        );
      }
      const friend = await getFriendById(c.env.DB, payment.friend_id);
      if (!friend?.line_user_id) {
        return c.json(
          { success: false, error: '送信先の LINE userId が解決できません', code: 'friend_not_linked' },
          409,
        );
      }

      const base = c.env.WORKER_URL || new URL(c.req.url).origin;
      const content = LINK_MESSAGE(paymentLinkUrl(base, link.token));

      // ② claim。取消・無効化との read-then-claim 競合を原子的に排除する
      const claimed = await claimPaymentLinkNotification(c.env.DB, {
        paymentId: payment.id,
        kind: 'link',
        sentFriendId: friend.id,
        sentLineUserId: friend.line_user_id,
        renderedContent: content,
      });
      if (!claimed) {
        // sending / unknown / success の既存行、または claim 条件 (live + 非 revoked)
        // が既に崩れている。push は取消不能なので自動再送はしない
        return c.json(
          { success: false, error: '送信済みか、送信できない状態です', code: 'not_claimable' },
          409,
        );
      }

      // ③ push 直前の再確認。claim から数百 ms の間の取消 / 無効化を弾く
      if (!(await isPaymentLinkSendable(c.env.DB, payment.id))) {
        await resolvePaymentNotification(c.env.DB, {
          notificationId: claimed.id,
          result: 'failed',
          failureReason: '送信直前に決済が取消 / 無効化されました',
        });
        return c.json(
          { success: false, error: '送信直前に決済が取消 / 無効化されました', code: 'not_sendable' },
          409,
        );
      }

      // ④ push
      let pushed = false;
      let failure: string | null = null;
      try {
        const [{ LineClient }, { buildMessage }, { getLineAccountById }] = await Promise.all([
          import('@line-crm/line-sdk'),
          import('../services/step-delivery.js'),
          import('@line-crm/db'),
        ]);
        const account = await getLineAccountById(c.env.DB, payment.line_account_id);
        const accessToken = account?.channel_access_token ?? c.env.LINE_CHANNEL_ACCESS_TOKEN;
        await new LineClient(accessToken).pushMessage(friend.line_user_id, [
          buildMessage('text', content),
        ]);
        pushed = true;
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
        console.error('POST /api/juku/payments/:id/send-link push failed:', err);
      }

      // ⑤ resolve
      await resolvePaymentNotification(c.env.DB, {
        notificationId: claimed.id,
        result: pushed ? 'success' : 'failed',
        failureReason: failure,
      });

      // ⑤' 繰り上げの期限同期。判定は **promotion_deadline の未同期**で行う —
      // 初回 push 失敗 → 再 claim → 再送成功では決済行が「既存」でも初送達なので、
      // 同期しないと発行時刻起点の暫定期限が残る
      let deadlineSynced = false;
      if (pushed && application.status === 'promoted' && !application.promotion_deadline) {
        deadlineSynced = await syncPromotionDeadlineOnSend(c.env.DB, {
          applicationId,
          paymentId: payment.id,
          deadline: promotionProvisionalDueAt(jstNow()),
        });
      }

      if (!pushed) {
        return c.json(
          { success: false, error: '送信に失敗しました。再試行できます', code: 'push_failed' },
          502,
        );
      }
      return c.json({ success: true, data: { paymentId: payment.id, deadlineSynced } });
    } catch (err) {
      console.error('POST /api/juku/payments/:id/send-link error:', err);
      return c.json({ success: false, error: 'Internal server error' }, 500);
    }
  },
);

// ========== 管理操作 (§12-3・M-B2) ==========
//
// **リンク無効化 / 決済取消は 3 段の順序が要件**（新規発行との競合を遮断する）:
//   ①先に状態を変える (revoked=1 / canceled 化 + canceled_at 刻印)
//     → 以後 `/pay` の claim・確定 CAS が新 Session の発行・公開を弾く
//   ②既知の生きた Session を expire — **失敗したら操作全体をエラーで返す**
//     (状態は変更済みなので新規発行は起きず、旧 Session だけが残る = 再試行で回収)
//   ③行の Session 欄をクリア (id 一致 CAS。欄を残すと再有効化時に失効済み URL を
//     生存中と誤判定する)
// ①〜②間の数秒窓で滑り込んだ支払いは §6-4 の `canceled → paid` 救済が事実として
// 記録し、`integrity_error` で人へ回る（金銭事実を消さない）。

/**
 * 3 段の②③。生きた Session が無ければ何もしない。expire に失敗したら false を
 * 返し、呼び出し側は**操作全体をエラーにする**（黙って続けると旧 Session が
 * 生きたまま残り、状態だけ変わった行に対して支払いが通ってしまう）。
 */
async function expireAndClearSession(
  c: Context<Env>,
  payment: PaymentRow,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const sessionId = payment.stripe_session_id;
  if (!sessionId) return { ok: true };

  const stripe = resolveStripeClient(c.env);
  if (!stripe) {
    return { ok: false, error: 'Stripe の設定が無いため決済セッションを失効できません' };
  }
  try {
    await stripe.expireCheckoutSession(sessionId);
  } catch (err) {
    // 既に expired / completed の 4xx は「もう開けない」ので続行してよい。
    // 5xx・429・ネットワーク断は本当に閉じられていないので中断する
    const retryable =
      typeof err === 'object' && err !== null && 'retryable' in err
        ? Boolean((err as { retryable?: unknown }).retryable)
        : true;
    if (retryable) {
      console.error('payment admin: expire session failed:', err);
      return {
        ok: false,
        error: '決済セッションを失効できませんでした。時間をおいて再実行してください',
      };
    }
  }
  // ③ 欄クリアは id 一致 CAS。照会中に新 Session が確定した行の欄を消さない
  await clearPaymentSession(c.env.DB, payment.id, sessionId);
  return { ok: true };
}

/** live 行 (無ければ 404) を解決する管理操作の共通前処理 */
async function livePaymentOf(
  c: Context<Env>,
  applicationId: string,
): Promise<PaymentRow | null> {
  return getLivePaymentByTarget(c.env.DB, JUKU_TUITION_PURPOSE, applicationId);
}

// 期限延長 (§12-3)。入力は §6-1 の正規化を通す — `Z` 付きを素通しすると 9 時間
// ずれて、延長したはずが直後に自動辞退へ落ちる
payments.post('/api/juku/payments/:id/extend', requireRole('owner', 'admin'), async (c) => {
  try {
    const applicationId = c.req.param('id')!;
    const body = await c.req.json<{ dueAt?: string }>().catch(() => ({}) as { dueAt?: string });
    if (!body.dueAt) {
      return c.json({ success: false, error: 'dueAt は必須です' }, 400);
    }
    const dueAt = normalizeDueAt(body.dueAt);
    if (!dueAt) {
      return c.json({ success: false, error: 'dueAt の形式が不正です', code: 'due_at_invalid' }, 400);
    }

    const payment = await livePaymentOf(c, applicationId);
    if (!payment) {
      return c.json({ success: false, error: '有効な決済がありません' }, 404);
    }
    if (payment.status !== 'pending') {
      return c.json(
        { success: false, error: '入金済みの決済は延長できません', code: 'not_pending' },
        409,
      );
    }
    // **短縮は拒否する** (P1-RT3)。生きた Session は元の期限まで開いたままなので、
    // 前倒しで expired → 自動辞退まで進んだ後に本人が支払えてしまう
    if (dueAt <= payment.due_at) {
      return c.json(
        {
          success: false,
          error: '延長のみできます。現在の期限より後の日時を指定してください',
          code: 'not_extension',
        },
        400,
      );
    }
    if (dueAt <= jstNow()) {
      return c.json(
        { success: false, error: '過去の日時は指定できません', code: 'due_at_past' },
        400,
      );
    }

    const applied = await extendPaymentDueAt(c.env.DB, {
      paymentId: payment.id,
      applicationId,
      dueAt,
    });
    if (!applied) {
      return c.json(
        { success: false, error: '状態が変わっています。画面を更新してください', code: 'conflict' },
        409,
      );
    }
    // 既送 URL はそのまま生きる (リンクは対象に紐づき不変)
    return c.json({ success: true, data: { paymentId: payment.id, dueAt } });
  } catch (err) {
    console.error('POST /api/juku/payments/:id/extend error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// expired の再有効化 (§12-3)。延長では効かない (`/pay` は live 行が無いと受付終了)
payments.post('/api/juku/payments/:id/reactivate', requireRole('owner', 'admin'), async (c) => {
  try {
    const applicationId = c.req.param('id')!;
    const body = await c.req.json<{ dueAt?: string; paymentId?: string }>().catch(
      () => ({}) as { dueAt?: string; paymentId?: string },
    );
    if (!body.dueAt || !body.paymentId) {
      return c.json({ success: false, error: 'paymentId と dueAt は必須です' }, 400);
    }
    const dueAt = normalizeDueAt(body.dueAt);
    if (!dueAt) {
      return c.json({ success: false, error: 'dueAt の形式が不正です', code: 'due_at_invalid' }, 400);
    }

    // 復活直後にまた期限切れへ落ちる期限を受け付けない
    if (dueAt <= jstNow()) {
      return c.json(
        { success: false, error: '過去の日時は指定できません', code: 'due_at_past' },
        400,
      );
    }

    // 「他に live 行が無い」は db 側の同一文条件が最終判定 (部分 UNIQUE 衝突を防ぐ)
    const applied = await reactivateExpiredPayment(c.env.DB, {
      paymentId: body.paymentId,
      dueAt,
    });
    if (!applied) {
      return c.json(
        {
          success: false,
          error:
            '再有効化できません。既に別の決済が有効になっているか、期限切れの決済ではありません',
          code: 'conflict',
        },
        409,
      );
    }
    return c.json({ success: true, data: { paymentId: body.paymentId, applicationId, dueAt } });
  } catch (err) {
    console.error('POST /api/juku/payments/:id/reactivate error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// 決済取消 (§12-3 の 3 段)。①canceled 化 → ②Session expire → ③欄クリア
payments.post('/api/juku/payments/:id/cancel', requireRole('owner', 'admin'), async (c) => {
  try {
    const applicationId = c.req.param('id')!;
    const payment = await livePaymentOf(c, applicationId);
    if (!payment) {
      return c.json({ success: false, error: '有効な決済がありません' }, 404);
    }
    if (payment.status === 'paid') {
      return c.json(
        { success: false, error: '入金済みの決済は取り消せません（返金は Stripe 側で行います）', code: 'paid' },
        409,
      );
    }

    // ① 先に状態を変える。以後 /pay の claim・確定 CAS が新 Session を弾く
    if (!(await cancelPayment(c.env.DB, payment.id))) {
      return c.json(
        { success: false, error: '状態が変わっています。画面を更新してください', code: 'conflict' },
        409,
      );
    }
    // ②③ 失敗したら操作全体をエラーで返す (状態は変更済みなので再実行で回収できる)
    const closed = await expireAndClearSession(c, payment);
    if (!closed.ok) return c.json({ success: false, error: closed.error, code: 'expire_failed' }, 502);

    return c.json({ success: true, data: { paymentId: payment.id } });
  } catch (err) {
    console.error('POST /api/juku/payments/:id/cancel error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// 決済リンクの無効化 / 再有効化 (§12-3)。無効化も 3 段の順序に従う
payments.post('/api/juku/payments/:id/link/revoke', requireRole('owner', 'admin'), async (c) => {
  try {
    const applicationId = c.req.param('id')!;
    const body = await c.req.json<{ revoked?: boolean }>().catch(() => ({}) as { revoked?: boolean });
    const revoked = body.revoked !== false;

    const link = await getPaymentLinkByTarget(c.env.DB, JUKU_TUITION_PURPOSE, applicationId);
    if (!link) {
      return c.json({ success: false, error: '決済リンクがありません' }, 404);
    }

    // ① 先に状態を変える
    if (!(await setPaymentLinkRevoked(c.env.DB, JUKU_TUITION_PURPOSE, applicationId, revoked))) {
      return c.json({ success: false, error: 'リンクの状態を変更できませんでした' }, 409);
    }
    if (revoked) {
      // ②③ 生きた Session を閉じる。再有効化のときは閉じる対象が無い
      const payment = await livePaymentOf(c, applicationId);
      if (payment) {
        const closed = await expireAndClearSession(c, payment);
        if (!closed.ok) {
          return c.json({ success: false, error: closed.error, code: 'expire_failed' }, 502);
        }
      }
    }
    return c.json({ success: true, data: { applicationId, revoked } });
  } catch (err) {
    console.error('POST /api/juku/payments/:id/link/revoke error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// トークン再生成 (§12-3・漏洩対応)。**既送 URL は無効化される** — revoke と違い、
// 本人には新 URL を個別送信で届け直す
payments.post('/api/juku/payments/:id/link/regenerate', requireRole('owner', 'admin'), async (c) => {
  try {
    const applicationId = c.req.param('id')!;
    const existing = await getPaymentLinkByTarget(c.env.DB, JUKU_TUITION_PURPOSE, applicationId);
    if (!existing) {
      return c.json({ success: false, error: '決済リンクがありません' }, 404);
    }

    // 旧 URL から到達できる Session も閉じる (漏洩対応の目的が「今開けないこと」)
    const payment = await livePaymentOf(c, applicationId);
    if (payment) {
      const closed = await expireAndClearSession(c, payment);
      if (!closed.ok) {
        return c.json({ success: false, error: closed.error, code: 'expire_failed' }, 502);
      }
    }

    const link = await regeneratePaymentLinkToken(c.env.DB, JUKU_TUITION_PURPOSE, applicationId);
    if (!link) {
      return c.json({ success: false, error: 'トークンを再生成できませんでした' }, 500);
    }
    const base = c.env.WORKER_URL || new URL(c.req.url).origin;
    return c.json({ success: true, data: { paymentUrl: paymentLinkUrl(base, link.token) } });
  } catch (err) {
    console.error('POST /api/juku/payments/:id/link/regenerate error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ========== LIFF Session 発行 (§6-3) ==========
//
// 認証スキップ + レート制限は middleware/auth.ts・middleware/rate-limit.ts の
// 設定で担保する (このハンドラ自身が本人性を検証するため)。

payments.post('/api/pay/session', async (c) => {
  try {
    const body = await c.req.json<{ token?: string }>().catch(() => ({}) as { token?: string });
    const token = body.token;
    if (!token) {
      return c.json({ success: false, error: 'token is required' }, 400);
    }

    // ⓪ LIFF ID トークン検証が最初。**検証インフラの失敗と本人不一致を区別する** —
    // ここではまだ「誰と一致すべきか」が分かっていないので、**どちらも「ご本人専用
    // です」には写像しない** (§6-3: その文言は④の一致検証の不一致にのみ使う)。
    //
    // 3 値の写像 (判断 #6 の 11 種目):
    //   unavailable  … LINE API 5xx / 429 / fetch 例外 / DB 失敗 → 再試行で直る
    //   unverified   … トークン自体が無効・失効 → **再試行ではなく開き直し**へ誘導する
    //                  (同じトークンで再試行しても必ず失敗する。リンクを開き直せば
    //                   LIFF が新しい ID トークンを発行して復帰できる)
    let callerLineUserId: string;
    try {
      const verification = await verifyCallerLineUserIdDetailed(c.req.header('Authorization'), c.env);
      if (verification.status === 'unavailable') {
        console.error('pay/session: id token verification unavailable (LINE API degraded)');
        return c.json({ success: true, data: { message: MESSAGES.verification_error } });
      }
      if (verification.status === 'unverified') {
        console.warn('pay/session: id token rejected (invalid or expired)');
        return c.json({ success: true, data: { message: MESSAGES.session_expired } });
      }
      callerLineUserId = verification.lineUserId;
    } catch (err) {
      // DB 失敗などの例外は「こちら側が確認できない」= unavailable と同じ扱い
      console.error('pay/session: id token verification failed:', err);
      return c.json({ success: true, data: { message: MESSAGES.verification_error } });
    }

    // ① token → payment_links
    const link = await getPaymentLinkByToken(c.env.DB, token);
    if (!link) {
      return c.json({ success: true, data: { message: MESSAGES.unavailable } });
    }
    const identity = PAYMENT_PURPOSE_IDENTITY[link.purpose];
    if (!identity) {
      return c.json({ success: true, data: { message: MESSAGES.unavailable } });
    }

    // ④ 一致検証は応募起点 (決済行の有無に関わらず成立する)
    const ownerLineUserId = await identity.resolveOwnerLineUserId(c.env.DB, link.target_id);
    if (!ownerLineUserId) {
      // friend が NULL (紐づけ解除等) で照合不能。状態を開示しない
      return c.json({ success: true, data: { message: MESSAGES.unavailable } });
    }
    if (ownerLineUserId !== callerLineUserId) {
      return c.json({ success: true, data: { message: MESSAGES.mismatch } });
    }

    // 一致検証通過後にだけ開封を計上する
    await recordPaymentLinkOpen(c.env.DB, token);

    // ②③ live 行の解決・revoked 判定 (開示は一致検証通過後)
    if (link.revoked) {
      return c.json({ success: true, data: { message: MESSAGES.revoked } });
    }
    const live = await getLivePaymentByTarget(c.env.DB, link.purpose, link.target_id);
    if (!live) {
      return c.json({ success: true, data: { message: MESSAGES.closed } });
    }
    if (live.status === 'paid') {
      return c.json({ success: true, data: { message: MESSAGES.already_paid } });
    }

    // ⑤ due_at 超過 → 期限切れ (cron 到達前でも即時反映)
    const now = jstNow();
    if (isTimeBefore(live.due_at, now)) {
      await expirePayment(c.env.DB, live.id, now);
      return c.json({ success: true, data: { message: MESSAGES.expired } });
    }

    // ⑤' Session 発行に進む前の friend 整合検証 (発行後の紐づけ付け替えを検出する)
    const currentFriendId = await identity.resolveCurrentFriendId(c.env.DB, link.target_id);
    if (live.friend_id !== currentFriendId) {
      await recordPaymentIntegrityError(
        c.env.DB,
        live.id,
        `決済行の friend_id (${live.friend_id ?? 'null'}) と応募の現在の friend_id (${currentFriendId ?? 'null'}) が不一致です`,
      );
      return c.json({ success: true, data: { message: MESSAGES.unavailable } });
    }

    // ⑥ Session 解決
    const stripeClient = resolveStripeClient(c.env);
    if (!stripeClient) {
      return c.json({ success: true, data: { message: MESSAGES.stripe_error } });
    }
    const liffId = c.env.PAY_LIFF_ID;
    if (!liffId) {
      console.error('[pay/session] PAY_LIFF_ID is not configured');
      return c.json({ success: false, error: 'PAY_LIFF_ID is not configured' }, 503);
    }
    const base = c.env.WORKER_URL || new URL(c.req.url).origin;
    const outcome = await issuePaymentSession(c.env.DB, stripeClient, {
      payment: live,
      now,
      successUrl: `${base}/?page=pay&token=${encodeURIComponent(token)}&liffId=${encodeURIComponent(liffId)}&done=1`,
      cancelUrl: `${base}/?page=pay&token=${encodeURIComponent(token)}&liffId=${encodeURIComponent(liffId)}&canceled=1`,
    });

    if (outcome.kind === 'redirect') {
      return c.json({ success: true, data: { redirect: outcome.url } });
    }
    return c.json({ success: true, data: { message: MESSAGES[outcome.code] } });
  } catch (err) {
    console.error('POST /api/pay/session error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

export { payments };
