/**
 * 応募受付 (spec §7.1 送信処理の要件 / 実装要件定義書 §3)。
 *
 * 冪等キーの claim は forms.ts の submit ハンドラ 1 箇所だけが行い、ここは
 * claim 済みを前提とする。処理は再入可能で、途中で中断した intake の再開や
 * 整合エラーからの retry で同じ関数を呼べる:
 *   応募作成 → 重複判定 → タグ付与 → 受付確認送信 → draft 削除
 *
 * 回答 (form_submissions) の保存成功をもって受付とするため、以降の副作用が
 * 失敗しても応答は 201 のまま。失敗は integrity_error に記録し、選考ビューの
 * 整合バッジ (M2 の GET /api/juku/integrity) で検知・再実行する。
 */

import {
  JUKU_SETTLED_STATUSES,
  applyJukuDuplicateMarks,
  createJukuApplication,
  claimJukuConfirmationSending,
  deleteJukuFormDraft,
  ensureTagByName,
  getJukuApplicationByFormSubmissionId,
  getJukuApplicationsForFriendInRound,
  getLineAccountById,
  jstNow,
  observeJukuMilestones,
  resolveJukuConfirmation,
  setJukuApplicationIntegrityError,
  type Form as DbForm,
  type JukuApplicationRow,
  type JukuApplicationWithSubmission,
  type JukuDuplicateMark,
  type JukuFormSettingsRow,
} from '@line-crm/db';
import { attachTagAndFireSideEffects } from './friend-tag-attach.js';
import { fireEvent } from './event-bus.js';
import {
  attachFunnelTag,
  ensureTagScenarioEnrollment,
  isTagAttached,
  jukuTagName,
  refireTagChange,
} from './juku-funnel-tags.js';

/** on_submit_message_* 未設定のフォーム向けの受付確認文面 */
const DEFAULT_CONFIRMATION_TEXT =
  'ご応募ありがとうございます。内容を確認のうえ、選考結果をご連絡します。';

export interface JukuIntakeEnv {
  DB: D1Database;
  LINE_CHANNEL_ACCESS_TOKEN: string;
  WORKER_URL: string;
}

export interface JukuIntakeInput {
  form: DbForm;
  settings: JukuFormSettingsRow;
  formSubmissionId: string;
  /** ID トークンで確定した友だち。検証不能なら null (未紐づけ応募) */
  friendId: string | null;
  /** draft 削除に使う。検証不能なら null */
  lineUserId: string | null;
  /** メッセージ内の /t リンクに friend を焼き込むための API オリジン */
  apiOrigin: string;
}

/**
 * 副作用は項目単位で扱う。どの項目も単独で冪等なので、retry は同じ関数を
 * 呼び直すだけで「まだ済んでいない項目」だけが実際に動く。
 */
export type JukuIntakeStep =
  | 'duplicate'
  /** タグ行の付与 (friend_tags への INSERT) */
  | 'tag_insert'
  /** タグ付与に伴う tag_change イベントの発火 */
  | 'tag_event'
  | 'scenario'
  | 'confirmation'
  | 'draft_delete'
  /** 期コードから導出する `塾<期>_応募` の付与 (ファネル実装要件定義書 §5.3) */
  | 'funnel_tag'
  /** 日次推移の applied milestone の観測 (同 §6) */
  | 'milestone';

export interface JukuIntakeStepFailure {
  step: JukuIntakeStep;
  error: string;
}

export interface JukuIntakeResult {
  application: JukuApplicationRow;
  failures: JukuIntakeStepFailure[];
}

export async function runJukuIntake(
  env: JukuIntakeEnv,
  input: JukuIntakeInput,
): Promise<JukuIntakeResult> {
  const db = env.DB;

  // 応募作成は再入可能。INSERT OR IGNORE + 再取得なので、同じ submission に
  // 対する同時復旧が衝突しても例外にならない
  const application = await createJukuApplication(db, {
    lineAccountId: input.settings.line_account_id,
    cohort: input.settings.cohort,
    round: input.settings.round,
    formSubmissionId: input.formSubmissionId,
    friendId: input.friendId,
  });

  const failures: JukuIntakeStepFailure[] = [];
  const run = async (step: JukuIntakeStep, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      failures.push({ step, error: errorText(err) });
    }
  };

  // 前回までに未完了だった項目。retry がどこから直すべきかの判断に使う
  const pending = pendingStepsOf(application.integrity_error);

  await run('duplicate', () => reconcileDuplicates(db, application));

  const tagId = input.form.on_submit_tag_id;
  if (application.friend_id && tagId) {
    const friendId = application.friend_id;
    // attachTagAndFireSideEffects は「タグが新規に付いたとき」しか
    // シナリオ登録も tag_change 発火もしない (added=false で早期 return)。
    // タグ INSERT の後で落ちると retry では復旧できないので、タグ行の付与と
    // その後続 (シナリオ・イベント) を別項目に分けて intake 側で保証する
    let tagEventDone = false;
    let tagInsertError: unknown = null;
    try {
      const { added } = await attachTagAndFireSideEffects(db, friendId, tagId, {
        defaultAccessToken: env.LINE_CHANNEL_ACCESS_TOKEN,
        workerUrl: env.WORKER_URL,
      });
      // added=true のときは helper が最後まで通って発火済み。added=false は
      // 「既にタグがある」だけなので、過去に取りこぼしが記録されていない
      // 場合に限り発火済みとみなす
      tagEventDone = added || !(pending.has('tag_insert') || pending.has('tag_event'));
    } catch (err) {
      tagInsertError = err;
    }

    if (tagInsertError !== null) {
      // 例外が出ても、タグ行が実在するなら INSERT 自体は完了している。
      // 実在確認は 1 回だけ引き、その単一の結果で「失敗を記録するか」と
      // 「この実行で発火するか」の両方を決める。2 回引くと、記録側が一時的な
      // 失敗で「行なし」と判断した直後に発火側が「行あり」と判断して発火し、
      // 「発火済みなのに記録が残る」= retry で二重発火、が起こり得る
      const attached = await isTagAttached(db, friendId, tagId).catch(() => null);

      if (attached === true) {
        // INSERT は完了済み。失敗として記録せず、この実行内で発火まで済ませる。
        // refireTagChange を通すと再 SELECT で判定が食い違うので直接発火する
        await run('tag_event', () =>
          fireEvent(db, 'tag_change', { friendId, eventData: { tagId, action: 'add' } }),
        );
      } else {
        // 行が無い (false) か、判定できない (null)。どちらもこの実行では発火
        // しない — 発火の根拠も同じ確認結果に依存しているため retry に委ねる。
        // retry では、行が実在すれば added=false + pending の tag_insert で
        // 1 回だけ補われ、行が無ければ attachTag が added=true で 1 回発火する
        failures.push({ step: 'tag_insert', error: errorText(tagInsertError) });
      }
    } else if (!tagEventDone) {
      // 非エラー経路 (pending 起点の取りこぼし補償)。ここは記録の判定を伴わない
      // ので、refireTagChange 内の実在確認と食い違う構造がない
      await run('tag_event', () => refireTagChange(db, friendId, tagId));
    }
    await run('scenario', () => ensureTagScenarioEnrollment(db, friendId, tagId));
  }

  await run('confirmation', () => sendConfirmation(env, input, application));

  if (input.lineUserId) {
    const lineUserId = input.lineUserId;
    // 削除後に古い PUT が後着してドラフトを復活させる経路は、保存側の
    // 応募済みガード (juku-drafts.ts) が塞ぐ
    await run('draft_delete', () => deleteJukuFormDraft(db, input.form.id, lineUserId));
  }

  await recordFunnelRecords(env, input, failures, run);

  await recordIntegrity(db, application.id, failures);

  const latest = (await getJukuApplicationByFormSubmissionId(db, input.formSubmissionId))!;
  return { application: latest, failures };
}

/**
 * 重複マークの再構成 (spec §7.2.2)。同一友だち × 同一期 × 同一募集ラウンドの
 * 応募群 (手動解除済みを除く) 全体を毎回組み直す。
 *
 * 正本の基準:
 *   - 確定系 (当選系・補欠・落選・辞退) の応募があれば、その最古のものを正本
 *     とする (既存応募を正としたまま、後の応募を参考扱いにする)
 *   - すべて選考前 (応募・選考中) なら、form_submission が最新のものを正本と
 *     する
 * 正本より前の応募が「重複(旧)」、後の応募が「重複(新)」。
 *
 * 「今処理している応募が最新」という前提を置かないのは、retry や orphan の
 * 復旧で intake が実行される順序が応募の新旧と一致しないため。全体を組み直す
 * ことで、相互参照や正本不在が構造的に起きない。
 */
export async function reconcileDuplicates(
  db: D1Database,
  application: JukuApplicationRow,
  attempt = 0,
): Promise<void> {
  if (!application.friend_id) return;

  const rows = await getJukuApplicationsForFriendInRound(db, {
    friendId: application.friend_id,
    cohort: application.cohort,
    round: application.round,
  });
  if (rows.length === 0) return;

  const classification = classifyJukuDuplicates(rows);
  const marks: JukuDuplicateMark[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const { duplicateOf, duplicateKind } = classification[i];

    if (row.duplicate_of === duplicateOf && row.duplicate_kind === duplicateKind) continue;
    marks.push({ id: row.id, expectedRev: row.rev, duplicateOf, duplicateKind });
  }

  const { applied, expected } = await applyJukuDuplicateMarks(db, marks);
  if (applied === expected) return;

  // 読み取りと書き込みの間に別の再構成が割り込んだ。材料を取り直して 1 回だけ
  // やり直し、それでも合わなければ整合エラーとして記録する (無限に粘らない)
  if (attempt === 0) {
    await reconcileDuplicates(db, application, 1);
    return;
  }
  throw new Error(
    `duplicate reconciliation conflicted (applied ${applied} of ${expected})`,
  );
}

export interface JukuDuplicateClassification {
  id: string;
  duplicateOf: string | null;
  duplicateKind: 'old' | 'new' | null;
}

/**
 * 重複マークの分類 (純関数)。rows は form_submission の created_at 昇順 (同値は
 * id 昇順) — `getJukuApplicationsForFriendInRound` の並びをそのまま前提にする。
 *
 * 自己修復 (ファネル実装要件定義書 §5.4) が「保存済み duplicate_kind を信用せず
 * 毎回計算した分類」を使うため、規則をここ 1 か所に持って共有する。
 */
export function classifyJukuDuplicates(
  rows: JukuApplicationWithSubmission[],
): JukuDuplicateClassification[] {
  if (rows.length === 0) return [];

  const primaryIndex = findPrimaryIndex(rows);
  return rows.map((row, i) => {
    const isPrimary = i === primaryIndex;
    return {
      id: row.id,
      duplicateOf: isPrimary ? null : rows[primaryIndex].id,
      duplicateKind: isPrimary ? null : i < primaryIndex ? 'old' : 'new',
    };
  });
}

/**
 * 前回の intake で未完了だった項目を integrity_error から復元する。
 * 記録が無い・壊れている場合は空集合 (= すべて完了済みとみなす) を返す。
 */
function pendingStepsOf(integrityError: string | null): Set<JukuIntakeStep> {
  if (!integrityError) return new Set();
  try {
    const parsed = JSON.parse(integrityError) as { failures?: Array<{ step?: string }> };
    return new Set(
      (parsed.failures ?? [])
        .map((f) => f.step)
        .filter((step): step is JukuIntakeStep => typeof step === 'string'),
    );
  } catch {
    return new Set();
  }
}

/** rows は form_submission の created_at 昇順 (同値は id 昇順) で渡る */
function findPrimaryIndex(rows: JukuApplicationWithSubmission[]): number {
  const settledIndex = rows.findIndex((r) => JUKU_SETTLED_STATUSES.includes(r.status));
  return settledIndex >= 0 ? settledIndex : rows.length - 1;
}

/** 重複判定が済んでいない応募を保留するときの記録 */
const DUPLICATE_UNRESOLVED = '重複判定が未完了のため保留しました';

/**
 * 集客ファネルの機械導出タグ (`塾<期>_応募`) と日次 milestone (applied) の記録。
 *
 * 重複判定が済んでいない応募には付けない — 現行 intake は duplicate 失敗後も続行し、
 * 判定前に読んだ application を使い続けるので、条件を付けないと後で重複と確定する
 * 応募へ剥奪不能なタグと誤った初到達日が残る。
 */
async function recordFunnelRecords(
  env: JukuIntakeEnv,
  input: JukuIntakeInput,
  failures: JukuIntakeStepFailure[],
  run: (step: JukuIntakeStep, fn: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const db = env.DB;

  if (failures.some((failure) => failure.step === 'duplicate')) {
    // retry で解消する (再構成が通れば同じ関数の呼び直しで続きが動く)
    failures.push({ step: 'funnel_tag', error: DUPLICATE_UNRESOLVED });
    failures.push({ step: 'milestone', error: DUPLICATE_UNRESOLVED });
    return;
  }

  let settled: JukuApplicationRow | null;
  try {
    settled = await getJukuApplicationByFormSubmissionId(db, input.formSubmissionId);
  } catch (err) {
    // 再読込自体の一時失敗で intake 全体を 500 化させない。retry で解消する
    failures.push({ step: 'funnel_tag', error: errorText(err) });
    failures.push({ step: 'milestone', error: errorText(err) });
    return;
  }

  const friendId = settled?.friend_id;
  // 正常な重複応募・未紐づけ応募は対象外として正常スキップする。failures に記録
  // すると、解消不能な整合エラーとして恒久的に残ってしまう
  if (!settled || !friendId || settled.duplicate_kind !== null) return;

  await run('funnel_tag', async () => {
    const tagId = await ensureTagByName(db, jukuTagName(settled.cohort, 'applied'));
    await attachFunnelTag(db, friendId, tagId, {
      push: { defaultAccessToken: env.LINE_CHANNEL_ACCESS_TOKEN, workerUrl: env.WORKER_URL },
    });
  });

  await run('milestone', async () => {
    const submittedAt = await submissionCreatedAt(db, input.formSubmissionId);
    if (!submittedAt) return;
    await observeJukuMilestones(db, settled.line_account_id, [
      {
        cohort: settled.cohort,
        stage: 'applied',
        subjectKey: friendId,
        reachedAt: submittedAt,
      },
    ]);
  });
}

/** applied の初到達日時は提出日時 (既存仕様の submittedAt と同一定義) */
async function submissionCreatedAt(
  db: D1Database,
  formSubmissionId: string,
): Promise<string | null> {
  const row = await db
    .prepare(`SELECT created_at FROM form_submissions WHERE id = ?`)
    .bind(formSubmissionId)
    .first<{ created_at: string }>();
  return row?.created_at ?? null;
}

/** 応募控えの組み立て。失敗しても受付確認自体は送るので、例外は空文字に落とす */
async function buildReceiptSafely(
  db: D1Database,
  input: JukuIntakeInput,
  application: JukuApplicationRow,
): Promise<string> {
  try {
    const submission = await db
      .prepare(`SELECT data FROM form_submissions WHERE id = ?`)
      .bind(application.form_submission_id)
      .first<{ data: string | null }>();
    const answers: unknown = submission?.data ? JSON.parse(submission.data) : {};
    const fields: unknown = input.form.fields ? JSON.parse(input.form.fields) : [];
    const { buildJukuReceiptText } = await import('./juku-receipt.js');
    return buildJukuReceiptText(
      fields,
      answers && typeof answers === 'object' && !Array.isArray(answers)
        ? (answers as Record<string, unknown>)
        : {},
    );
  } catch {
    return '';
  }
}

/**
 * 受付確認送信。confirmation_status の楽観 UPDATE で 'sending' を確保できた
 * ときだけ push する (並行再開・retry は 0 行更新でスキップ)。push 後に中断
 * すると 'sending' のまま残り、整合一覧で「送信状態不明」として手動確認する。
 */
async function sendConfirmation(
  env: JukuIntakeEnv,
  input: JukuIntakeInput,
  application: JukuApplicationRow,
): Promise<void> {
  const db = env.DB;
  if (!application.friend_id) return;

  const friend = await db
    .prepare(`SELECT * FROM friends WHERE id = ?`)
    .bind(application.friend_id)
    .first<{
      id: string;
      line_user_id: string;
      display_name: string | null;
      user_id: string | null;
      ref_code: string | null;
      metadata: string | null;
    }>();
  if (!friend?.line_user_id) return;

  const claimed = await claimJukuConfirmationSending(db, application.id);
  if (!claimed) return;

  // push が通ったあとの失敗 (messages_log の記録など) を 'failed' にすると、
  // retry が同じ応募者に受付確認をもう 1 通送ってしまう。LINE 送信は取り消せない
  // ので、push 後の中断は 'sending' のまま残して整合一覧の手動確認に回す
  let pushed = false;

  try {
    const { LineClient } = await import('@line-crm/line-sdk');
    const account = await getLineAccountById(db, input.settings.line_account_id);
    const accessToken = account?.channel_access_token ?? env.LINE_CHANNEL_ACCESS_TOKEN;

    const { buildMessage, expandVariables, messageToLogPayload, resolveMetadata } = await import(
      './step-delivery.js'
    );

    const messageType = input.form.on_submit_message_type ?? 'text';
    const rawContent = input.form.on_submit_message_content ?? DEFAULT_CONFIRMATION_TEXT;
    const resolvedMeta = await resolveMetadata(db, {
      user_id: friend.user_id,
      metadata: friend.metadata,
    });
    const expanded = expandVariables(
      rawContent,
      {
        id: friend.id,
        display_name: friend.display_name,
        user_id: friend.user_id,
        ref_code: friend.ref_code,
        metadata: resolvedMeta,
      },
      input.apiOrigin,
      messageType,
    );
    const { appendFriendToTrackedLinks } = await import('./auto-track.js');
    const decorated = await appendFriendToTrackedLinks(db, expanded, input.apiOrigin, friend.id);

    // 応募控え (希望クラスの写し + フォーム定義から拾う今後の予定)。応募者は
    // 送信後に自分の希望クラスや連絡時期を見返せないため追記する。
    // 変数展開・リンク加工の「後」にリテラルとして足す — 回答由来のテキストを
    // テンプレートエンジンに通さない (juku 登録前の無検証 submit で保存された
    // データが orphan retry で流入し得るため)。flex は構造化 JSON なので
    // text のときだけ。控えが作れなくても受付確認そのものは止めない
    let finalContent = decorated;
    if (messageType === 'text') {
      const receipt = await buildReceiptSafely(db, input, application);
      const { appendReceiptWithinLimit } = await import('./juku-receipt.js');
      finalContent = appendReceiptWithinLimit(decorated, receipt);
    }
    const message = buildMessage(messageType, finalContent);

    const lineClient = new LineClient(accessToken);
    await lineClient.pushMessage(friend.line_user_id, [message]);
    pushed = true;

    const payload = messageToLogPayload(message);
    await db
      .prepare(
        `INSERT INTO messages_log
           (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id,
            source, line_account_id, created_at)
         VALUES (?, ?, 'outgoing', ?, ?, NULL, NULL, 'auto_reply', ?, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        friend.id,
        payload.messageType,
        payload.content,
        input.settings.line_account_id,
        jstNow(),
      )
      .run();

    await resolveJukuConfirmation(db, application.id, 'sent');
  } catch (err) {
    if (!pushed) await resolveJukuConfirmation(db, application.id, 'failed');
    throw err;
  }
}

async function recordIntegrity(
  db: D1Database,
  applicationId: string,
  failures: JukuIntakeStepFailure[],
): Promise<void> {
  const payload =
    failures.length > 0 ? JSON.stringify({ at: jstNow(), failures }) : null;
  await setJukuApplicationIntegrityError(db, applicationId, payload);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
